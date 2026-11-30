import recovery from "../src/index.js";

export async function onRequest(context) {
  return recovery.fetch(context.request, context.env);
}
