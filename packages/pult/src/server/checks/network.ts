import net from "node:net";

export const RU_WHOIS_HOST = "whois.tcinet.ru";

/** whois-запрос на порт 43 TCI (для зон `.ru`, `.su`, `.рф`). */
export function fetchWhois(
  domain: string,
  host = RU_WHOIS_HOST,
  timeoutMs = 10_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let data = "";
    const socket = net.createConnection({ host, port: 43 });
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const fail = (error: Error) => {
      finish(() => {
        socket.destroy();
        reject(error);
      });
    };
    const timer = setTimeout(() => {
      fail(new Error(`whois: таймаут ${timeoutMs} мс`));
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write(`${domain}\r\n`);
    });
    socket.on("data", (chunk: string) => {
      data += chunk;
    });
    socket.on("end", () => {
      finish(() => resolve(data));
    });
    socket.on("error", (error) => {
      fail(error instanceof Error ? error : new Error(String(error)));
    });
    socket.on("close", () => {
      if (!settled) finish(() => resolve(data));
    });
  });
}

/** RDAP-запрос для зон, у которых есть RDAP (не `.ru`). */
export async function fetchRdap(domain: string, timeoutMs = 10_000): Promise<unknown> {
  const response = await fetch(`https://rdap.org/domain/${encodeURIComponent(domain)}`, {
    // rdap.org за Cloudflare отвечает 403 на User-Agent: node по умолчанию.
    headers: { accept: "application/rdap+json", "user-agent": "pult-check/1.0" },
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`RDAP ответил HTTP ${response.status}`);
  return (await response.json()) as unknown;
}
