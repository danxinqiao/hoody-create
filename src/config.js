export async function loadConfig(env, fallbacks) {
  const flags = env.TEST_FLAGS;
  if (!flags || typeof flags.getStringValue !== "function") return env;

  const resolved = { ...env };
  await Promise.all(
    Object.entries(fallbacks).map(async ([key, fallback]) => {
      const current = resolved[key];
      const base = typeof current === "string" ? current : fallback;
      try {
        resolved[key] = await flags.getStringValue(key, base);
      } catch (error) {
        console.error(`[config] Flagship read failed for ${key}`, error);
      }
    }),
  );
  return resolved;
}
