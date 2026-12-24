/** Requests per client address per minute, per replica. */
const RATE_LIMITS = { register: 10, authorize: 30, token: 60 } as const;

export function rateLimiter() {
  const counts = new Map<string, { window: number; count: number }>();
  return (route: keyof typeof RATE_LIMITS, ip: string) => {
    const window = Math.floor(Date.now() / 60_000);
    const key = `${route} ${ip}`;
    const entry = counts.get(key);
    if (!entry || entry.window !== window) {
      if (counts.size > 10_000)
        for (const [stale, value] of counts)
          if (value.window !== window) counts.delete(stale);
      counts.set(key, { window, count: 1 });
      return false;
    }
    entry.count += 1;
    return entry.count > RATE_LIMITS[route];
  };
}
