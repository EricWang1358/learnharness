export function locked(error: unknown): boolean;
export function retryBusy<T>(attempt: () => T | Promise<T>, options?: {
  signal?: AbortSignal; timeout?: number;
}): Promise<T>;
