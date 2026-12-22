/** An error the API answers with: status, a message a person can act on, and details for the page. */
export function httpError(statusCode: number, message: string, details?: unknown) {
  return Object.assign(new Error(message), { statusCode, details });
}
