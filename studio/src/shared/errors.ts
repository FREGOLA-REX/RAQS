// The boundary between a caller's mistake and a platform fault, shared by the agent plane and the web client.

/** Bad input, or a state that does not allow the request. The message is written for the caller to act on. */
export class RequestError extends Error {
  override name = "RequestError";
}
