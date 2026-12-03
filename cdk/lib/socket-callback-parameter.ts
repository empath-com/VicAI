// Shared name only: the API stack must not reference the socket stack.
export const getSocketCallbackUrlParameterName = (stackPrefix: string) =>
  `/${stackPrefix}/SocketCallbackUrl`;
