---
layout: post
title: SGLang 源码阅读：RadixAttention 如何用一棵字典树复用 KV Cache
categories:
  - 📢 行业观察
  - 🤖 Agent 与推理框架
tags: [大语言模型, LLM 推理, SGLang, KV Cache, 系统设计]
date: 2026-12-26 22:47:00
---

# SGLang 源码阅读：RadixAttention 如何用一棵字典树复用 KV Cache

> 上一篇我读了
> [vLLM 的请求生命周期](https://lazypool-blog.netlify.app/2026/12/13/vllm-request-lifecycle/)，
> 讲一个请求从 HTTP 进到 token 出的全过程。但 vLLM 只是这片江湖的一个山头。在它
> 对面，[SGLang](https://github.com/sgl-project/sglang) 用一张完全不同的王牌打出
> 了名气——**RadixAttention**。它不是在“怎么算”上做文章，而是在“算过的东西能不能
> 别再算”上做文章：把 KV Cache 按前缀组织成一棵字典树，让两个只差最后几个 token
> 的请求共享前面所有 token 的计算。这篇文章就顺着 SGLang 的源码，把这棵树怎么长
> 出来、怎么被复用、又怎么被驱逐，一行行读下来。

写这篇文章时，SGLang 的 radix cache 位于
`python/sglang/srt/mem_cache/radix_cache.py`。为了把主线讲清楚，我略去了多模
态、EAGLE 投机解码、分层缓存这些旁支，只保留最核心的一条路径：**文本请求的
prompt 与输出如何进入这棵树、如何命中、如何被 LRU 驱逐**。

## 为什么 KV Cache 要复用？

先说清楚动机，否则后面的一切都显得多余。Transformer 的自回归生成，每产生一个新
token 都要把整个序列重新过一遍 attention；如果没有缓存，这一步要重复计算前面所有
token 的 K 和 V。KV Cache 就是把这些中间结果存下来，decode 时只算新增的那一个
token。但缓存本身很贵：一个 7B 模型、batch 稍大一点，KV Cache 就能轻松吃掉几十
GB 显存。

问题在于，**很多请求的前缀是重复的**。看这几个场景：

- **多轮对话**：每一轮的 prompt 都是上一轮 prompt 加上新的一问一答，前缀几乎完全
  重叠；
- **少样本学习**：几十个请求共享同一段 few-shot 示例，只有最后的真实问题不同；
- **并行采样 / 自一致性**：同一个 prompt 采样多个答案，前缀一模一样；
- **树搜索 / agent 规划**：从同一个节点发散出多条分支，共享到达该节点的整条路
  径。

如果每个请求都从头算一遍这些重复前缀，显存和时间都被白白浪费。vLLM 的 V0 早期对
此无能为力（后来才补了 automatic prefix caching），而 SGLang 从设计的第一天起就
把 “自动复用前缀”当成了核心抽象。这就是 RadixAttention。

## 一张地图：运行时里这棵树长在哪

先建立全局。SGLang 的运行时（`sglang/srt/`）核心是三块：**scheduler**（调度
器）、 **radix cache**（这棵字典树）和 **memory pool**（paged KV 显存池）。它们
的关系大致是：

```mermaid
flowchart LR
  A["请求（token ids）"] --> B["Scheduler"]
  B --> C["RadixCache（CPU 字典树）"]
  C --> D["Memory Pool（GPU paged KV）"]
  B --> D
  B --> E["Model Runner（前向）"]
  E --> D
```

关键的分工是：**树本身只存在 CPU 内存里**，它的每个节点记录“一段 token 序列”以及
“这段序列对应的 KV 存在显存池的哪些槽位上”。真正的 K/V 张量始终躺在 GPU 的 paged
memory 里，树只是它们的索引。这样树可以长得很大、维护成本很低，而显存里始终只有
一份 KV。

这个设计对应源码里的两个类：`RadixCache`（整棵树 + 增删查改）和 `TreeNode`（单个
节点）。我们先看节点。

## 第三站之前，先认识 TreeNode

`TreeNode` 是整棵树的基本单元。它的字段（我去掉了一部分旁支）长这样：

```python
class TreeNode:
    def __init__(self):
        self.children = defaultdict(TreeNode)  # key -> 子节点
        self.parent = None
        self.key = None        # 本节点对应的 token 序列
        self.value = None      # 这段 token 对应的 KV 槽位（GPU 上的索引）
        self.lock_ref = 0      # 引用计数：被多少个"运行中"请求占用
        self.last_access_time = time.monotonic()
```

有几个字段值得单独拿出来说：

- `children` 是一张字典，从“下一个 token 序列的 key”映射到子节点。这正是字典树的
  形态——从根节点出发，沿着 token 一路向下走。
- `value` 不是 K/V 张量本身，而是一个 `torch.Tensor`，里面装的是这段序列在 paged
  KV 池里的**槽位索引**（int64 的一行）。真正的大块显存在别处，节点只握着一张“门
  票”。
- `lock_ref` 是引用计数。一个请求正在使用某个前缀时，会把这个前缀沿途所有节点的
  `lock_ref` 加一，告诉驱逐逻辑“这段现在别删”。这正是后面要讲的“引用计数 +
  LRU”双保险的一半。

有了节点，再看树。`RadixCache` 持有一个 `root_node`，从它开始，整棵树按 token 序
列组织。一个请求的完整 token 序列，就是从根走到某个叶子的一整条路径。

## 第四站：match_prefix——最长前缀匹配

请求进来后，第一步是问树：“我的 token 序列，你能匹配到多长？”。这就是
`match_prefix` 的职责。它的核心是一个沿着树往下走的循环：

```python
def _match_prefix_helper(self, node, key):
    value = []
    while len(key) > 0 and key.child_key() in node.children:
        child = node.children[key.child_key()]
        node.last_access_time = time.monotonic()
        prefix_len = child.key.match(key)
        value.append(child.value)
        node = child
        key = key[prefix_len:]
    return value, node
```

这段循环做了三件事，每一件都值得品味：

1. **边走边匹配**：`key.child_key()` 取当前 key 的“第一个块”（默认按 1 个 token
   一页，所以就是一个 token），去 `node.children` 里查有没有这个子节点。有，就进
   入；没有，循环结束——此时 `node` 就是**最长公共前缀的终点**。
2. **边匹配边刷新时间戳**：每走一步都更新 `last_access_time`。这是 LRU 的依据：
   刚被访问过的节点“更年轻”，驱逐时排在后面。
3. **边匹配边收集 value**：把沿途每个节点的 `value` 收集起来，这些就是已命中的
   KV 槽位，可以直接复用。

`match_prefix` 返回两个东西：命中的长度 `prefix_len` 和终点节点。如果匹配恰好结
束在某个节点的中间（比如请求的前缀只覆盖了节点的一部分），SGLang 会把这个节
点**分裂**成两个——公共部分留在上面，剩余部分挂成新子节点。这一步叫做
`_split_node`，它保证了后续插入和复用都精确到 token 边界，是整棵树“能共享到极
致”的关键。

## 第五站：insert——把新 token 长进树里

匹配完之后，未命中的那部分 token 是“新”的，需要插入树中。`_insert_helper` 和
`match_prefix` 是同一个循环的镜像：

```python
def _insert_helper(self, node, key, value):
    total_prefix_length = 0
    while len(key) > 0 and key.child_key() in node.children:
        node = node.children[key.child_key()]
        node.last_access_time = time.monotonic()
        prefix_len = node.key.match(key)
        total_prefix_length += prefix_len
        key = key[prefix_len:]
        value = value[prefix_len:]
        if prefix_len < len(node.key):
            node = self._split_node(node.key, node, prefix_len)
    # 到这里，key 剩下的部分都是全新的，挂成新节点
    if len(key):
        new_node = TreeNode()
        new_node.parent = node
        new_node.key = key
        new_node.value = value
        node.children[key.child_key()] = new_node
        node = new_node
    return total_prefix_length, node
```

前半段和 `match_prefix` 一模一样，就是在已有节点里尽量往下走，遇到不匹配的地方就
把节点切开。走不动之后，剩下的 `key` 就是全新的一段，直接 `new TreeNode()` 挂上
去。

注意 `insert` 返回的 `prefix_len`：它表示“这次插入里，有多少 token 其实是复用已
有的 KV”。调度器拿着这个数字，就知道这个请求实际需要从显存池新分配多少槽位——**命
中的那部分，一个字节都不重新算、不重新存**。

于是，两个请求如果共享一个前缀，第二个请求进来时，`match_prefix` 一路走到公共终
点， `insert` 只在公共终点之后追加它自己独有的那一小段。树就是靠这套“先匹配、再
插入”的组合拳，把公共前缀的 KV 精确地复用了。

## 第六站：lock_ref——正在用的节点不许动

这里有个隐患：请求 A 命中了前缀 P，正在用 P 的 KV 做前向；这时显存不够了，驱逐逻
辑如果手一滑把 P 删了，A 就会读到悬空的槽位。SGLang 用引用计数堵住这个口子：

```python
def inc_lock_ref(self, node):
    while node != self.root_node:
        if node.lock_ref == 0:
            self.evictable_size -= len(node.key)
        node.lock_ref += 1
        node = node.parent
```

一个请求开始使用某个前缀时，会从这个前缀的终点节点开始，**沿着 parent 一路走到
根**，把沿途每个节点的 `lock_ref` 加一。释放时 `dec_lock_ref` 再一路减回来。这
样，只要还有请求占用，这条路径上的所有节点都处于“被保护”状态。

这个细节解释了为什么 `lock_ref` 要设计成“沿途累加”而不是“只加终点”：因为前缀树
上，父节点是子节点存在的前提。删掉一个中间节点，它下面整棵子树都会失去意义。所以
保护必须是路径级别的，而不是节点级别的。

## 第七站：evict——LRU 驱逐与递归合并

显存是有限的，树不能无限长。`evict` 负责在空间不足时，从树里摘掉“最不常用”的叶
子：

```python
def evict(self, num_tokens):
    leaves = self.evictable_leaves()        # 所有 lock_ref == 0 的叶子
    heap = [(node.last_access_time, node) for node in leaves]
    heapq.heapify(heap)
    num_evicted = 0
    while num_evicted < num_tokens and heap:
        _, node = heapq.heappop(heap)       # 最久没被访问的叶子
        self.free(node.value)               # 释放它占的 KV 槽位
        num_evicted += len(node.key)
        self._delete_leaf(node)
        # 父节点如果也变成叶子且无人占用，就加入候选堆继续考虑
        if not node.parent.children and node.parent.lock_ref == 0:
            heapq.heappush(heap, (node.parent.last_access_time, node.parent))
    return num_evicted
```

这段代码体现了两条规则：

1. **只驱逐叶子**：树的中间节点永远不能直接删，因为它下面还挂着别的请求的未来。
   所以驱逐从叶子开始，自底向上。
2. **LRU + 引用计数**：候选堆里只放 `lock_ref == 0` 的叶子，按
   `last_access_time` 排序，最久没被访问的先出局。这正是论文里“LRU eviction
   policy，辅以引用计数保护”的实现。

删掉一个叶子后，它的父节点可能因此变成新的叶子（没有子节点了），而且如果这个父节
点也没被任何请求占用，它就成了新的驱逐候选，被重新塞回堆里。这样一路自底向上合
并，一次驱逐可以释放一整条“已经没人用”的分支。

## 第八站：cache-aware scheduling——让共享的请求凑在一起

树做好了，剩下最后一块拼图：**调度**。前缀缓存能不能发挥作用，取决于“共享同一前
缀的请求”是不是在相邻的时间窗口里到来。SGLang 的调度器在 `scheduler.py` 里维护这
棵树（实例名 `tree_cache`），并在每次调度时做一件 vLLM 早期没有的
事——**cache-aware scheduling**：尽量把命中同一前缀的请求排在相邻的位置一起调度，
提高缓存局部性和命中率。

整体流程可以串成下面这张时序图：

```mermaid
sequenceDiagram
  participant S as Scheduler
  participant R as RadixCache（CPU）
  participant M as Memory Pool（GPU）
  S->>R: match_prefix(token_ids)
  R-->>S: prefix_len, 终点节点
  S->>M: 只为未命中的 token 分配 KV 槽位
  S->>R: inc_lock_ref（保护沿途节点）
  S->>S: 前向 + 采样（只算未命中部分）
  S->>R: insert（把新 token 挂进树）
  S->>R: dec_lock_ref（释放保护）
  Note over R,M: 显存不够时，evict 驱逐最久未用的叶子
```

## 第九站：和 vLLM 的 automatic prefix caching 比一比

读到这里，你大概会想到 vLLM 也有类似的“自动前缀缓存”。两者目标相同，实现思路却截
然不同，值得放在一起对比：

| 维度 | SGLang RadixAttention | vLLM automatic prefix caching |
| --- | --- | --- |
| 数据结构 | 一棵**字典树（radix tree）**，精确按前缀组织 | **块哈希表**（hash block → KV block） |
| 匹配方式 | 沿树逐 token 走，`O(前缀长度)` | 对 prompt 分块求哈希，查表命中 |
| 复用粒度 | 精确到 token（默认 1 token 一页） | 精确到 block（一个 block 多个 token） |
| 共享范围 | 天然支持任意前缀的层级共享 | 只有完全相同的 block 才能命中 |
| 调度 | cache-aware scheduling，主动凑共享请求 | 相对被动，靠命中率自然受益 |

两者的本质区别是：**树能表达“层次共享”，哈希表只能表达“完全相等”**。一个
100-token 的前缀和另一个 99-token 的前缀，在哈希表里是两个几乎完全不同但又有大量
重叠的 block 集合；在字典树里，它们天然共享前 99 个 token 的路径。这种“部分重
叠”的复用，正是多轮对话和树搜索场景里最常见的形态，也是 RadixAttention 名字里
“radix” 的真正含义。

当然，树的代价是 CPU 端的匹配和维护开销，以及那套 `lock_ref` / 递归合并的复杂逻
辑。 vLLM 的哈希方案更简单、更轻量。两者没有绝对优劣，只是把复杂度放到了不同的位
置。

## 尾声：一棵树背后的一套世界观

读完这一趟，我最深的感受是：RadixAttention 的价值不在某一个巧妙的数据结构，而在
于它把“缓存复用”从**一个工程技巧**提升成了**一个一等公民的抽象**。

它逼着你去重新审视“一个请求是什么”：不再是一段孤立的文本，而是“从根节点出发的一
条路径”；“生成一个新 token”不再只是前向传播，而是“在这条路径上再长出一个节点”。
一旦用树的视角看问题，前缀共享、LRU 驱逐、引用计数保护这些看似零散的设计，全都收
敛成了同一个问题的不同侧面——**如何让一棵不断生长的树，在有限的显存里，记住尽可能
多、尽可能有用、又绝对不读错的东西**。

vLLM 用 `num_computed_tokens` 这一个计数器统一了 prefill 和 decode；SGLang 用一
棵树统一了“缓存、复用、驱逐、调度”。这种“用一个简单的抽象，覆盖一堆复杂场景”的设
计，正是读这些优秀系统代码时最让人上瘾的地方。
