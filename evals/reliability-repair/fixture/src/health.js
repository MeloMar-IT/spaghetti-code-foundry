// One probe, raced against a short timeout.
export async function healthy(probe) {
  const slow = new Promise((resolve) => setTimeout(() => resolve(false), 200));
  try {
    return await Promise.race([probe(), slow]);
  } catch {
    return false;
  }
}
