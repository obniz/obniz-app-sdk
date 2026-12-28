export async function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Wait until the promise is settled, but not longer than `ms`.
 * @returns false if it is not settled yet.
 */
export async function settledWithin(
  promise: Promise<unknown>,
  ms: number
): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    const onSettled = () => {
      clearTimeout(timer);
      resolve(true);
    };
    promise.then(onSettled, onSettled);
  });
}

export type UnionOmit<T, U extends keyof T> = T extends T ? Omit<T, U> : never;
