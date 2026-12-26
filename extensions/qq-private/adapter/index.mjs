// QQ 私聊小适配器：只声明 SurfCore 外接模块的入口和接收范围。
// SnowLuma / OneBot 的业务细节全部在 ../module/index.mjs。
import { createPrivateQqService } from '../module/index.mjs';

export const IDENTITY = Object.freeze({ publisher: 'local-user', name: 'qq-private', version: '0.2.0' });
export const CHANNEL = 'private:owner';

export function createExtension(options = {}) {
  const service = createPrivateQqService({ dataDir: options.dataDir, complete: options.complete });
  const pack = {
    identity: { ...IDENTITY, source: 'qq-private', channel: CHANNEL },
    capabilities: {
      timing: 'realtime',
      shape: 'single',
      identityMode: 'known',
      direction: 'both',
      frequency: 'human',
      modality: 'text',
    },
    open(ctx) { return service.open(ctx); },
    close() { return service.close(); },
    send(intent) { return service.send(intent); },
    health() { return service.health(); },
  };
  return {
    pack,
    reception: { accountId: 'owner', channels: [CHANNEL], types: ['qq.private.message'] },
    nativeCapabilities: { 'qq.private.status': () => service.status() },
  };
}

export default { createExtension };
