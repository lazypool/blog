---
layout: post
title: vLLM 源码阅读：当一个请求到来时，先后发生了什么？
categories:
  - 📢 行业观察
  - 🤖 Agent 与推理框架
tags: [大语言模型, LLM 推理, vLLM, 系统设计]
date: 2026-12-13 10:00:00
---

# vLLM 源码阅读：当一个请求到来时，先后发生了什么？

> 长久以来，我一直觉得推理引擎是个"黑盒"。你 `pip install vllm` 之后敲下一行
> `vllm serve Qwen/Qwen2.5-7B-Instruct`，然后 `curl` 一个 JSON 进去，几秒种后文
> 字就流了出来。中间发生了什么？似乎没人说得清。直到最近我终于按捺不住，把
> [vLLM](https://github.com/vllm-project/vllm) 的源码 clone 下来，顺着一个请求从
> 进到出的路径，一行行读了下去。

写这篇博客的时候，vLLM 已经演进到了 **V1 架构**（`vllm/v1/`）。V1 相比老旧的 V0
是一次彻底的重写：它把引擎拆成了**前端**（API 服务器进程）和**后端**
（EngineCore 进程），中间用 ZMQ 通信；调度器不再区分"prefill 阶段"和"decode 阶
段"，而是用一套统一的 `num_computed_tokens` 计数把两者粘合在一起。本文基于
`main` 分支（commit `17323e0b1c`）源码，沿着**一个 `/v1/chat/completions` 请
求**从 HTTP 进入、分词、调度、前向、采样、再到流式返回的完整路径，按代码执行的先
后顺序逐段分析。

需要事先说明的是，vLLM 的代码庞大且迭代极快，本文只关注一条主线：**文本生成类模
型（decoder-only，单卡、非 pipeline 并行、非投机解码）** 的请求路径。多模
态、LoRA、 KV 传输、数据并行等旁支一律略过，否则篇幅会失控。

## 整体架构：一个请求要穿过几个进程？

在深入代码之前，先建立一张地图。V1 架构下，`vllm serve` 启动后大致是这样一个结
构：

```mermaid
flowchart TD
  subgraph APIServer["API 服务器进程（前端）"]
    A["FastAPI / Uvicorn"] --> B["OpenAIServingChat"]
    B --> C["AsyncLLM（异步引擎封装）"]
    C --> D["InputProcessor / OutputProcessor"]
  end
  subgraph EngineCore["EngineCore 进程（后端）"]
    E["EngineCore.run_busy_loop"] --> F["Scheduler"]
    F --> G["ModelExecutor / GPUWorker"]
    G --> H["GPUModelRunner"]
  end
  D --> J["ZMQ: add_request（输入）"]
  J --> E
  E --> K["ZMQ: EngineCoreOutputs（输出）"]
  K --> C
  H --> I["GPU：模型前向 + 采样"]
```

这个架构最值得玩味的地方在于：**前端和后端是两个进程**。前端只做"翻译"——把 HTTP
请求翻译成引擎能懂的 `EngineCoreRequest`，再把引擎吐出来的 token 翻译回 OpenAI
协议的 JSON；后端则专心做一件事——**不停地在忙循环里调度并执行**。两者之间只通过
两条 ZMQ 通道交流：一条从前往后送请求，一条从后往前送结果。

为什么要这么拆？一个直接的好处是**事件循环不被阻塞**。分词、模板渲染、多模态预处
理这些可能很慢的活儿都在前端进程里用 `asyncio` 完成，而真正吃 GPU 的后端进程可以
独立地、同步地、以极低的延迟一个 step 一个 step 地跑。后面你会反复看到这种"前端
尽量把脏活干完，后端只干最核心的活"的分工。

## 第一站：HTTP 入口——OpenAIServingChat

请求进入的第一个有意义的函数是
`vllm/entrypoints/openai/chat_completion/serving.py` 里的
`OpenAIServingChat`。FastAPI 路由器把 `/v1/chat/completions` 路由到这里，而
`create_chat_completion` 是整个流程的起点。它做了几件小事后，把工作交给了
`_create_chat_completion`：

```python
async def create_chat_completion(
    self,
    request: ChatCompletionRequest,
    raw_request: Request | None = None,
) -> AsyncGenerator[str, None] | ChatCompletionResponse | ErrorResponse:
    # An empty `messages` list would otherwise pass validation and only
    # raise an IndexError in get_chat_request_role() after a full
    # generation. Reject it before any work is scheduled.
    if not request.messages:
        return self.create_error_response(
            VLLMValidationError(
                "messages must be a non-empty list.", parameter="messages"
            )
        )
    return await self._with_kv_transfer_rejection_cleanup(
        self._create_chat_completion(request, raw_request), request, raw_request
    )
```

`_create_chat_completion` 是真正的"翻译官"，我们把它的骨架拆开看：

```python
async def _create_chat_completion(
    self, request, raw_request=None
):
    tokenizer = self.renderer.tokenizer
    # 1) 构建 chat template 参数与（可选的）tool/reasoning 解析器
    chat_template_kwargs = self._effective_chat_template_kwargs(request)
    parser = self._make_parser(request, tokenizer, chat_template_kwargs) \
        if self.parser_cls is not None else None

    # 2) 渲染：把 messages 列表渲染成 prompt，并分词
    result = await self.render_chat_request(request)
    if isinstance(result, ErrorResponse):
        return result
    conversation, engine_inputs = result

    request_id = f"chatcmpl-{self._base_request_id(raw_request, request.request_id)}"

    # 3) 计算 max_tokens，构建 SamplingParams
    max_tokens = get_max_tokens(max_model_len, request.max_tokens, ...)
    sampling_params = request.to_sampling_params(max_tokens, self.default_sampling_params)

    # 4) 提交给引擎，拿到一个异步生成器
    generator = self.engine_client.generate(
        engine_input, sampling_params, sub_request_id,
        lora_request=lora_request, trace_headers=trace_headers, ...
    )
    ...
    # 5) 根据是否 stream，包装成 SSE 流或完整响应
    if request.stream:
        return self.chat_completion_stream_generator(request, result_generator, ...)
    return await self.chat_completion_full_generator(request, result_generator, ...)
```

注意这里的两个关键产物：

- `engine_inputs`：由 `render_chat_request` 得到，是已经**渲染并分词**好的输入，
  其中包含了 `prompt_token_ids`（token id 列表）。这一步对应着下面要讲的
  `render_chat`。
- `sampling_params`：由 HTTP 请求里的 `temperature`、`top_p`、`max_tokens` 等字
  段转换而来，是引擎采样阶段要用的"采样说明书"。

## 第二站：渲染与分词——从 messages 到 token ids

`render_chat_request` 一路委托到了 `OnlineRenderer.render_chat`。这一步虽然不在
本文的主线上（它属于渲染器而非引擎），但它是"请求从人类可读到机器可读"的分水岭，
值得一笔带过。它的职责是：

1. 用 chat template（如 Qwen 的 `<|im_start|>`）把 `messages` 拼成一段完整文本；
2. 用 tokenizer 把文本切成 token ids；
3. 产出 `EngineInput`，其中 `type` 为 `"token"`（纯文本）或 `"multimodal"`（多模
   态）。

```python
async def render_chat_request(self, request, tok_params=None):
    error_check_ret = await self._check_model(request)
    if error_check_ret is not None:
        return error_check_ret
    self._preflight(request.n or 1)
    return await self.online_renderer.render_chat(request, tok_params=tok_params)
```

到这一步为止，我们还在**前端进程**里。接下来的主角登
场：`engine_client.generate`。

## 第三站：AsyncLLM.generate——请求进入异步引擎

`self.engine_client` 的类型是 `EngineClient`，在 V1 架构下它的实现就是
`vllm/v1/engine/async_llm.py` 里的 `AsyncLLM`。`generate` 的 docstring 把整个后
续流程概括得极清楚，我们直接看：

```python
async def generate(
    self, prompt, sampling_params, request_id, *, ...
) -> AsyncGenerator[RequestOutput, None]:
    """Main function called by the API server to kick off a request
        * 1) Making an AsyncStream corresponding to the Request.
        * 2) Processing the Input.
        * 3) Adding the Request to the Detokenizer.
        * 4) Adding the Request to the EngineCore (separate process).
    """
    q: RequestOutputCollector | None = None
    try:
        q = await self.add_request(
            request_id, prompt, sampling_params, ...)

        # The output_handler task pushes items into the queue.
        # This task pulls from the queue and yields to caller.
        finished = False
        while not finished:
            # Note: drain queue without await if possible (avoids
            # task switching under load which helps performance).
            out = q.get_nowait() or await q.get()
            assert isinstance(out, RequestOutput)
            finished = out.finished
            if out is not STREAM_FINISHED:
                yield out
    except (asyncio.CancelledError, GeneratorExit):
        if q is not None:
            await self.abort(q.request_id, internal=True)
        raise
    ...
    finally:
        if q is not None:
            q.close()
```

`generate` 是个**异步生成器**：它先 `await self.add_request(...)` 把请求挂到引擎
上，拿到一个队列 `q`（`RequestOutputCollector`），然后死循环地从 `q` 里取输
出、`yield` 出去。真正的 token 是后台的 `output_handler` 任务塞进 `q` 的（后面第
11 站会讲）。一旦客户端断开（`CancelledError`），就调用 `abort` 把这个请求在引擎
里也取消掉——这是一个很重要的细节：**流式请求的生命周期和 HTTP 连接的存续是绑定在
一起的**。

## 第四站：add_request 与 InputProcessor——生成 EngineCoreRequest

`add_request` 是前端把请求"翻译"成后端能懂的结构的核心。我们看关键分支：

```python
async def add_request(
    self, request_id, prompt, params, arrival_time=None, ...) -> RequestOutputCollector:
    ...
    # Convert Input --> Request.
    if isinstance(prompt, dict) and "type" in prompt:
        # Rendered EngineInput; no blocking preprocessing needed.
        request = self.input_processor.process_inputs(
            request_id, prompt, params,
            supported_tasks=await self.get_supported_tasks(), ...)
    else:
        # Raw prompts require tokenization, which must not block the event loop.
        request = await self.input_processor.process_inputs_async(...)

    self.input_processor.assign_request_id(request)

    # Create a new output collector for the request.
    queue = RequestOutputCollector(params.output_kind, request.request_id)
    ...
    await self._add_request(request, prompt_text, None, 0, queue)
    return queue
```

而 `_add_request` 干两件事：先在本地登记这个请求，再把它**发给后端的 EngineCore
进程**：

```python
async def _add_request(self, request, prompt, parent_req, index, queue):
    # Register locally before the first await so concurrent tasks see this request.
    self.output_processor.add_request(request, prompt, parent_req, index, queue)
    # Add the EngineCoreRequest to EngineCore (separate process).
    await self.engine_core.add_request_async(request)
    if self.log_requests:
        logger.info("Added request %s.", request.request_id)
```

`InputProcessor.process_inputs` 的产物是 `EngineCoreRequest`，这个结构定义在
`vllm/v1/engine/__init__.py`，是**前后端之间的契约**：

```python
class EngineCoreRequest(msgspec.Struct, array_like=True, omit_defaults=True, gc=False):
    request_id: str
    prompt_token_ids: np.ndarray | None   # 分词后的 prompt
    mm_features: list[MultiModalFeatureSpec] | None
    sampling_params: SamplingParams | None
    pooling_params: PoolingParams | None
    arrival_time: float
    lora_request: LoRARequest | None
    cache_salt: str | None
    data_parallel_rank: int | None
    prompt_embeds: torch.Tensor | None = None
    ...
    priority: int = 0
    trace_headers: Mapping[str, str] | None = None
    ...
```

它用 `msgspec` 定义而非 `dataclass`，就是为了能**高效地跨进程序列
化**（`array_like` 让它像数组一样紧凑编码）。其中 `prompt_token_ids` 在跨进程时
是 `np.ndarray`，前端先把 list 转成 32 位 int 的 ndarray，跨 ZMQ 时作为一帧二进
制传出，省去逐元素编码的开销——这个细节足以说明 vLLM 对"前端到后端"这条通道的极致
优化。

`assign_request_id` 也值得一提：它把用户给的 request id 存到 `external_req_id`，
再在内部重新生成一个 `f"{external_req_id}-{random_uuid():.8}"` 的唯一 id。这样即
使用户传了重复的 id，引擎内部也不会串。

## 第五站：跨进程传输——ZMQ 与 core_client

`engine_core.add_request_async(request)` 这条 await 背后，是把
`EngineCoreRequest` 序列化后经 ZMQ 发给后端进程。`vllm/v1/engine/core_client.py`
中，`MPClient` 维护了一个 `zmq.ROUTER` socket 用于发输入、一个 `zmq.PULL` socket
用于收输出：

```python
class MPClient(EngineCoreClient):
    ...
    # ZMQ setup.
    sync_ctx = zmq.Context(io_threads=2)
    self.ctx = zmq.asyncio.Context(sync_ctx) if asyncio_mode else sync_ctx
    ...
    self.input_socket = self.resources.input_socket = make_zmq_socket(
        ..., zmq.ROUTER, ...)
    self.output_socket = make_zmq_socket(self.ctx, bind_addresses.outputs[0], zmq.PULL)
    ...
```

至此，请求离开了前端进程，进入了真正干活的后端。接下来的一切都发生在
`EngineCore` 进程里。

## 第六站：EngineCore 忙循环——run_busy_loop

后端进程的主函数是 `EngineCoreProc.run_busy_loop`。它就是一个死循环，反复做两件
事：**收请求**、**跑一步**：

```python
def run_busy_loop(self):
    """Core busy loop of the EngineCore."""
    while self._handle_shutdown():
        # 1) Poll the input queue until there is work to do.
        self._process_input_queue()
        # Publish request counts before and after GPU step to ensure freshness.
        self._maybe_publish_request_counts()
        # 2) Step the engine core and return the outputs.
        self._process_engine_step()
        self._maybe_publish_request_counts()
    raise SystemExit
```

`_process_input_queue` 从 ZMQ 收请求，然后调 `_handle_client_request` 分发；而
`_process_engine_step` 是真正"跑一步"的地方：

```python
def _process_engine_step(self) -> bool:
    """Called only when there are unfinished local requests."""
    get_watch_dog().feed()
    # Step the engine core.
    outputs, model_executed = self.step_fn()
    # Put EngineCoreOutputs into the output queue.
    for output in outputs.items() if outputs else ():
        self.output_queue.put_nowait(output)
    self.post_step(model_executed)
    return model_executed
```

`step_fn` 就是 `EngineCore.step`（下一站细讲）。收到的请求经由
`_handle_client_request` 分到 `EngineCore.add_request`，最终进入调度器：

```python
def add_request(self, request: Request, request_wave: int = 0):
    """Add request to the scheduler."""
    ...
    self.scheduler.add_request(request)
```

注意类型变化：前端发来的是 `EngineCoreRequest`，到了后端，`add_request` 收到的参
数已经变成了 `Request`。这是因为 core_client 在 ZMQ 这一侧就把它从
`EngineCoreRequest` 转成了 `vllm/v1/request.py` 里的 `Request`（通过
`Request.from_engine_core_request`）。`Request` 是后端调度器真正操作的对象，它维
护了请求的完整状态。

## 第七站：Scheduler.add_request——请求进入等待队列

调度器的 `add_request` 做的事不多，但意义重大：它把请求放进等待队列，并把状态标
记为 `WAITING`：

```python
def add_request(self, request: Request) -> None:
    existing = self.requests.get(request.request_id)
    if existing is not None:
        ...  # 流式输入场景：追加入队
    else:
        if request.resumable:
            request.streaming_queue = deque()
        if self.connector is not None:
            self.connector.on_new_request(request)
        self._enqueue_waiting_request(request)
        self.requests[request.request_id] = request
        ...
        if self.log_stats:
            request.record_event(EngineCoreEventType.QUEUED)
```

而 `Request` 在构造时就把状态设成了 `WAITING`，并记录了两个后续调度至关重要的计
数：

```python
class Request:
    def __init__(self, request_id, prompt_token_ids, sampling_params, ...):
        ...
        self.status = RequestStatus.WAITING
        ...
        self.num_prompt_tokens = length_from_prompt_token_ids_or_embeds(
            self.prompt_token_ids, prompt_embeds)
        ...
        self.num_computed_tokens = 0
```

**`num_computed_tokens` 是 V1 调度器的灵魂。** 理解了它，就理解了 V1 为什么不需
要区分 prefill 和 decode。我先按下不表，下一节展开。

## 第八站：Scheduler.schedule——统一的 prefill/decode 调度

每个 step，`EngineCore.step` 都会调一次 `scheduler.schedule()`，产出一个
`SchedulerOutput` 告诉 worker 这一步该算哪些请求、各算多少个 token：

```python
def step(self) -> tuple[dict[int, EngineCoreOutputs], bool]:
    """Schedule, execute, and make output."""
    if not self.scheduler.has_requests():
        return {}, False
    scheduler_output = self.scheduler.schedule(self._should_throttle_prefills())
    if scheduler_output.total_num_scheduled_tokens > 0:
        self.num_executed_steps += 1
    future = self.model_executor.execute_model(scheduler_output, non_block=True)
    grammar_output = self.scheduler.get_grammar_bitmask(scheduler_output)
    with self.log_error_detail(scheduler_output):
        model_output = self._wait_for_output(future)
        if model_output is None:
            model_output = self.model_executor.sample_tokens(grammar_output)
    ...
    engine_core_outputs = self.scheduler.update_from_output(
        scheduler_output, model_output)
    ...
    return engine_core_outputs, scheduler_output.total_num_scheduled_tokens > 0
```

注意这个 `step` 的节奏：**调度 → 执行 → 更新**。三者首尾相接，循环往复，就是引擎
的心跳。

现在看 `schedule` 最核心的注释——它正面回答了"V1 为什么不区分 prefill/decode"：

```python
def schedule(self, throttle_prefills: bool = False) -> SchedulerOutput:
    self.current_step += 1
    # NOTE(woosuk) on the scheduling algorithm:
    # There's no "decoding phase" nor "prefill phase" in the scheduler.
    # Each request just has the num_computed_tokens and
    # num_tokens_with_spec. num_tokens_with_spec =
    # len(prompt_token_ids) + len(output_token_ids) + len(spec_token_ids).
    # At each step, the scheduler tries to assign tokens to the requests
    # so that each request's num_computed_tokens can catch up its
    # num_tokens_with_spec. This is general enough to cover
    # chunked prefills, prefix caching, speculative decoding,
    # and the "jump decoding" optimization in the future.
    ...
```

这个设计可以概括成一句话：**每个请求都只有一个目标，就是让 `num_computed_tokens`
追平 `num_tokens`**（prompt 长度 + 已生成 token 数）。一个刚进来的请求
`num_computed_tokens == 0`，它欠了一大堆 token，这一步就会一次性地（或分块
地）"补"很多 token——这就是**prefill**；一个已经生成到第 100 个 token 的请求，每
次只欠 1 个 token，这一步就只算 1 个——这就是**decode**。两者没有任何类型上的区
别，只是"欠债多寡"不同。

调度时，先处理已经在 `running` 队列里的请求（decode 优先，因为它们已经占着 KV
cache，必须持续推进），再处理 `waiting` 队列里的新请求：

```python
    # First, schedule the RUNNING requests.
    req_index = 0
    while req_index < len(self.running) and token_budget > 0:
        request = self.running[req_index]
        ...
        num_new_tokens = (
            request.num_tokens_with_spec
            + request.num_output_placeholders
            - request.num_computed_tokens
        )
        if 0 < long_prefill_token_threshold < num_new_tokens:
            num_new_tokens = long_prefill_token_threshold
        num_new_tokens = min(
            num_new_tokens, token_budget, input_budget - draft_slots)
        ...
```

`token_budget`（`max_num_scheduled_tokens`）限制了一个 step 里最多算多少个
token， `input_budget`（`max_num_batched_tokens`）限制了进入前向的 token 总量。
当请求数变多、预算吃紧时，长 prefill 会被 `long_prefill_token_threshold` 切成小
块（即 chunked prefill），避免一个超长 prompt 把其他请求饿死。

新请求被调度时，会从 waiting 队列弹出、进入 running 队列，状态变为 `RUNNING`，并
分配 KV cache：

```python
    request = request_queue.pop_request()
    self.deferred_waiting.discard(request)
    self.running.append(request)
    ...
    scheduled_new_reqs.append(request)
    ...
    req_to_new_blocks[request_id] = self.kv_cache_manager.get_blocks(request_id)
    num_scheduled_tokens[request_id] = num_new_tokens
    token_budget -= num_new_tokens
    input_budget -= num_new_tokens + draft_slots
    request.status = RequestStatus.RUNNING
    request.num_computed_tokens = num_computed_tokens
```

`self.kv_cache_manager.allocate_slots` 在前一步（`_try_schedule` 内部）已为这批
token 分配好 KV cache 的物理块。至此，`SchedulerOutput` 攒齐
了：`scheduled_new_reqs`（本 step 首次调度的请求）、`scheduled_cached_reqs`（已
缓存过、只需发增量的请求）、 `num_scheduled_tokens`（每个请求算几个 token）等。

用一张图概括这个"欠债还钱"模型：

```mermaid
flowchart TD
  A["请求进入：num_computed_tokens = 0"] --> B["欠债 = num_tokens - num_computed_tokens"]
  B --> C{"欠债 > 1 ?"}
  C -- "是（prefill）" --> D["一次性/分块补多个 token"]
  C -- "否（decode）" --> E["每步只补 1 个 token"]
  D --> F["前向 + 采样"]
  E --> F
  F --> G["num_computed_tokens 增加"]
  G --> H{"num_computed_tokens >= num_tokens + max_tokens ?"}
  H -- "否" --> B
  H -- "是" --> I["请求结束"]
```

## 第九站：模型执行——execute_model 与真正的 forward

`EngineCore.step` 里那句
`self.model_executor.execute_model(scheduler_output, non_block=True)` 会把
`SchedulerOutput` 送到 worker。在 GPU 上，入口是 `vllm/v1/worker/gpu_worker.py`
的 `GPUWorker.execute_model`：

```python
@torch.inference_mode()
@with_gpu_sync_check
@start_iteration_timing
def execute_model(self, scheduler_output: "SchedulerOutput"):
    ...
    forward_pass = scheduler_output.total_num_scheduled_tokens > 0
    ...
    with self.annotate_profile(scheduler_output):
        output = self.model_runner.execute_model(
            scheduler_output, intermediate_tensors)
        ...
        return output
    ...
```

真正干活的是 `vllm/v1/worker/gpu/model_runner.py` 的
`GPUModelRunner.execute_model`。它的前半段在**同步请求状态**——把本 step 新增的、
更新的、结束的请求反映到本地缓存里：

```python
def execute_model(self, scheduler_output, intermediate_tensors=None, ...):
    if not dummy_run:
        self.draft_tokens_handler.begin_step(scheduler_output)
        # Update the request states.
        self.update_pp_decode_requests()
        self.finish_requests(scheduler_output)   # 释放已结束请求的本地状态
        self.free_states(scheduler_output)
        self.add_requests(scheduler_output)      # 缓存新请求的 prompt 数据
        self.update_requests(scheduler_output)   # 更新已缓存请求的增量
        ...
    # 计算 batch 规模，决定走 cudagraph 还是 eager
    num_reqs = len(scheduler_output.num_scheduled_tokens)
    num_toks = scheduler_output.total_num_scheduled_tokens
    ...
    input_batch = self.prepare_inputs(
        scheduler_output, batch_req_state, batch_desc, num_active_loras)
    block_tables, slot_mappings = self.prepare_attn(input_batch)
    ...
    # 真正的模型前向：隐藏态 -> logits
    ...
```

`prepare_inputs` 把散落在各个请求里的 token id、位置编码拼成一个稠密的
`InputBatch`；`prepare_attn` 则算出每个 token 在 KV cache 里的**块表**（block
table）和**槽位映射**（slot mapping）。这两样东西是 PagedAttention 的核心：KV
cache 被切成一个个固定大小的 block，不连续存放，attention 计算时靠块表去索引。

模型的 forward 部分我在这里略去——它是一层层 attention + MLP 的叠加，最终在最后一
层产出每个位置的 logits。想深入了解 attention 优化（RoPE、GQA、KV-Cache）的读
者，可以回看我的两篇旧
文：[Llama1-3](https://lazypool-blog.netlify.app/2025/01/09/llama123/) 和
[长序列注意力优化](https://lazypool-blog.netlify.app/2025/05/17/long-sequence-advanced-attention/)。

## 第十站：采样——sample_tokens

前向得到 logits 之后，紧接着是采样。`sample_tokens` 在 `GPUModelRunner` 里，摘录
关键部分：

```python
def sample_tokens(self, grammar_output: GrammarOutput | None):
    ...
    hidden_states = self.execute_model_state.hidden_states
    ...
    # Last rank: sample tokens
    sampler_output, num_sampled, num_rejected = self.sample(
        hidden_states, input_batch, grammar_output)
    ...
    model_runner_output = ModelRunnerOutput(
        req_ids=input_batch.req_ids,
        sampled_token_ids=None,
        prompt_logprobs_dict=prompt_logprobs_dict,
        ...)
    ...
```

`self.sample` 内部会按每个请求的 `SamplingParams` 走不同的采样策略：贪心（取
argmax）、top-k / top-p 采样等。产出的 `sampled_token_ids` 是这一步每个请求新生
成的 token（prefill 时是 prompt 的最后一个 token 位置，decode 时是新
token）。`grammar_output` 则用于 structured output（如 JSON 约束）时的语法掩码，
非本文主线，略过。

## 第十一站：状态更新——update_from_output

采样的结果回到调度器，由 `Scheduler.update_from_output` 收尾。它把每个请求新生成
的 token 追加进去、推进 `num_computed_tokens`、并判断是否该结束了：

```python
def update_from_output(self, scheduler_output, model_runner_output):
    sampled_token_ids = model_runner_output.sampled_token_ids
    ...
    for req_id, num_tokens_scheduled in num_scheduled_tokens.items():
        request = self.requests.get(req_id)
        ...
        generated_token_ids = (
            sampled_token_ids[req_index] if sampled_token_ids else [])
        ...
        # 判断 stop / max_tokens / EOS，更新 request 状态
        ...
```

`num_computed_tokens` 在这里被推进，输出 token 被追加进
`request.output_token_ids`；当命中停止条件（生成了 EOS、达到了 `max_tokens`、或
命中了 stop 字符串）时，请求状态被标记为 finished，其 `finish_reason` 会被塞进
`EngineCoreOutput`。

这一步的产物是 `EngineCoreOutputs`——一堆按请求组织的 `EngineCoreOutput`，每个里
含 `new_token_ids`（本 step 新生成的 token）、`finish_reason`、`new_logprobs`
等：

```python
class EngineCoreOutput(msgspec.Struct, array_like=True, ...):
    request_id: str
    new_token_ids: list[int]
    new_logprobs: LogprobsLists | None = None
    finish_reason: FinishReason | None = None
    stop_reason: int | str | None = None
    ...
```

## 第十二站：输出回流——从 EngineCore 到 HTTP 流

`EngineCoreOutputs` 被 `_process_engine_step` 塞进 `output_queue`，经 ZMQ 传回前
端进程。前端 `AsyncLLM` 的 `_run_output_handler` 是一个后台任务，专门从 ZMQ 拉输
出、做 detokenize、再塞进每个请求各自的队列：

```python
async def output_handler():
    while True:
        # 1) Pull EngineCoreOutputs from the EngineCore.
        outputs = await engine_core.get_output_async()
        num_outputs = len(outputs.outputs)
        ...
        for start in range(0, num_outputs, chunk_size):
            end = start + chunk_size
            outputs_slice = engine_core_outputs[start:end]
            # 2) Process EngineCoreOutputs.
            processed_outputs = output_processor.process_outputs(
                outputs_slice, outputs.timestamp, iteration_stats, ...)
            ...
```

`output_processor.process_outputs` 里，token id 被 detokenize 成文本，封装成
`RequestOutput`，再 `put` 进对应的 `RequestOutputCollector` 队列——这正是第三站里
`generate` 死循环 `await q.get()` 的那个 `q`。

最后，`generate` yield 出去的 `RequestOutput` 回到第一站的
`chat_completion_stream_generator_raw`，被包装成 OpenAI 协议的 SSE 帧：

```python
async for res in result_generator:
    for output in res.outputs:
        i = output.index
        ...
        delta_text = output.text
        delta_message, finish_reason = processor.step(
            delta_text, as_list(output.token_ids),
            output.finish_reason, res.prompt_token_ids)
        ...
        chunk = ChatCompletionStreamResponse(
            id=request_id, object=chunk_object_type,
            created=created_time, choices=[choice_data], model=model_name)
        yield chunk
```

于是，一段段 `data: {"choices":[{"delta":{"content":"..."}}]}\n\n` 就沿着 HTTP
连接流回了客户端。

## 尾声：串起全流程

把上面的 12 站串成一条线，就是一个请求的完整生命周期：

```mermaid
sequenceDiagram
  participant C as 客户端
  participant F as API 前端（AsyncLLM）
  participant E as EngineCore（后端）
  participant G as GPU
  C->>F: POST /v1/chat/completions
  F->>F: render_chat（模板 + 分词）
  F->>F: process_inputs → EngineCoreRequest
  F->>E: ZMQ add_request
  E->>E: Scheduler.add_request（进入 waiting）
  loop 每个 step（忙循环）
    E->>E: schedule（补 num_computed_tokens 的欠债）
    E->>G: execute_model（前向）
    G->>E: logits → sample_tokens
    E->>E: update_from_output（追加 token / 判断结束）
    E->>F: ZMQ EngineCoreOutputs
    F->>F: detokenize → RequestOutput
    F->>C: SSE 流式返回
  end
  F->>C: data: [DONE]
```

读完这一趟，我最深的感受有两点。其一，**vLLM 的成功首先来自架构的克制**：把"翻
译" 和"执行"彻底分离，前端只管把脏活干完、后端只专注最核心的调度与计算，中间用一
条紧凑的二进制通道连接。其二，**`num_computed_tokens` 这个看似普通的计数器，用最
朴素的方式统一了 prefill、decode、chunked prefill、前缀缓存、投机解码等一系列复
杂特性**—— 把"阶段"从第一公民降格成了"欠债多寡"的副产品。这种"用一个简单抽象覆盖
多个复杂场景"的设计，正是读优秀系统代码最过瘾的地方。
