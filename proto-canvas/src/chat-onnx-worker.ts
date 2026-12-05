import { env, pipeline, PreTrainedTokenizer, InterruptableStoppingCriteria, TextStreamer } from '@huggingface/transformers';
import { desktopTools } from './apps/chat-tools.ts';
import type { WorkerReply, WorkerRequest } from './backend/chat/onnx.ts';
import type { TextGenerationPipeline } from '@huggingface/transformers';

const model = 'LiquidAI/LFM2.5-1.2B-JP-202606-ONNX';
const revision = '01b5a0a33d22253d5ee52b367d2375eeb113b7cd';
env.allowLocalModels = false;
env.remotePathTemplate = '{model}/resolve/' + revision + '/';
if (env.backends.onnx.wasm) env.backends.onnx.wasm.numThreads = 1;

const send = (reply: WorkerReply) => postMessage(reply);
const jobs = new Map<number, InterruptableStoppingCriteria>();
let generator: TextGenerationPipeline | undefined;
let queue = Promise.resolve();

async function prepare(id: number) {
  const instance: TextGenerationPipeline = await pipeline('text-generation', model, {
    device: 'webgpu', dtype: 'q4f16', revision,
    progress_callback(info) {
      if (info.status === 'progress' && info.file.endsWith('.onnx_data') && info.total) {
        send({ id, type: 'progress', percent: Math.min(100, Math.floor(info.loaded * 100 / info.total)) });
      }
    },
  });
  if (!instance.tokenizer) {
    // Some model registries cannot discover the tokenizer in a cached or mirrored model.
    const [json, config] = await Promise.all(['tokenizer.json', 'tokenizer_config.json'].map(async file => {
      const response = await fetch(new URL(model + '/resolve/' + revision + '/' + file, env.remoteHost));
      if (!response.ok) throw new Error('Tokenizer download failed');
      return response.json();
    }));
    instance.tokenizer = new PreTrainedTokenizer(json, config);
  }
  generator = instance;
}

globalThis.addEventListener('message', (event: MessageEvent<WorkerRequest>) => {
  const request = event.data;
  if (request.type === 'cancel') {
    jobs.get(request.id)?.interrupt();
    jobs.delete(request.id);
    return;
  }
  const stopping = new InterruptableStoppingCriteria();
  jobs.set(request.id, stopping);
  queue = queue.then(async () => {
    if (!jobs.has(request.id)) return;
    try {
      let content = '';
      if (request.type === 'prepare') await prepare(request.id);
      else {
        if (!generator?.tokenizer) throw new Error('Model is unavailable');
        let raw = '';
        let shown = 0;
        const publish = (value: string, complete = false) => {
          // Special tokens delimit tool calls and turn boundaries. Only prose reaches the preview.
          const marker = value.indexOf('<|');
          const end = marker >= 0 ? marker : !complete && value.endsWith('<') ? value.length - 1 : value.length;
          if (end > shown && jobs.has(request.id)) {
            send({ id: request.id, type: 'delta', content: value.slice(shown, end) });
            shown = end;
          }
        };
        const streamer = new TextStreamer(generator.tokenizer, {
          skip_prompt: true, skip_special_tokens: false,
          callback_function(chunk) {
            raw += chunk;
            publish(raw);
          },
        });
        const results = await generator(request.messages, {
          max_new_tokens: 256, do_sample: false, stopping_criteria: [stopping], streamer,
          ...(request.tools ? { tools: [...desktopTools] } : {}),
        });
        const generated = results[0]?.generated_text;
        const reply = typeof generated === 'string' ? generated : generated?.at(-1)?.content;
        if (typeof reply === 'string') content = reply;
        if (!shown || content.startsWith(raw.slice(0, shown))) publish(content, true);
      }
      if (jobs.has(request.id)) send({ id: request.id, type: 'result', content });
    } catch {
      if (jobs.has(request.id)) send({ id: request.id, type: 'error' });
    } finally {
      jobs.delete(request.id);
    }
  });
});
