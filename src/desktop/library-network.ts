import { session, type Session } from 'electron';
import { isPrivateHost } from './network-policy';

export async function configureLibraryNetwork(target: Session = session.defaultSession) {
  const direct = session.fromPartition('shizang-library-direct', { cache: false });
  await direct.setProxy({ mode: 'direct' });
  const schemes = ['http', 'https'];
  for (const scheme of schemes) {
    target.protocol.handle(scheme, request => {
      const network = isPrivateHost(new URL(request.url).hostname) ? direct : target;
      return network.fetch(request, { bypassCustomProtocolHandlers: true, redirect: 'manual' });
    });
  }
  return async () => {
    for (const scheme of schemes) target.protocol.unhandle(scheme);
    await direct.closeAllConnections();
  };
}
