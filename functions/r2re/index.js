import recovery from '../../extensions/r2-recovery/index.js';

export async function onRequest(context) {
  return recovery.fetch(context.request, context.env);
}
