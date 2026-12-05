/** Polls `done` every 100 ms until it is true; fails after a minute (a test's own timeout bounds it sooner). */
export async function until(done: () => Promise<boolean>): Promise<void> {
  for (let waited = 0; waited < 600; waited += 1) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("not within the time");
}
