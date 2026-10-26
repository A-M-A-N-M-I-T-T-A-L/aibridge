/**
 * websession/gateway — programmatic access to the OpenAI-compatible local gateway.
 */
export { createGateway, type GatewayHandle, type GatewayOptions } from "./server.js";
export { chunkPayload, completePayload, accumulate } from "./openai.js";
