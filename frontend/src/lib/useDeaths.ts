import { useEffect, useState } from "react";
import { api } from "./api";
import { onWake } from "./sockets";

/** The newest unread death of one account; `count` includes the earlier unread ones. */
export interface AccountDeath { accountId: string; name: string; message: string; at: string; count: number }

/** Unread deaths of every account the user can see. The server sends the whole list on connect and after each change. */
export function useDeaths() {
  const [deaths, setDeaths] = useState<AccountDeath[]>([]);
  useEffect(() => {
    let cancelled = false, socket: WebSocket, retry: ReturnType<typeof setTimeout>;
    function connect() {
      const current = new WebSocket(`${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.host}/ws/deaths`);
      socket = current;
      current.onmessage = event => {
        if (cancelled) return;
        try {
          const message = JSON.parse(event.data);
          if (message.type === "deaths") setDeaths(message.deaths);
        } catch { /* Not a message for us. */ }
      };
      current.onerror = () => current.close();
      current.onclose = event => {
        if (!cancelled && event.code !== 4401 && event.code !== 4403) retry = setTimeout(connect, 5000);
      };
    }
    connect();
    const stopWake = onWake(() => socket.close());
    return () => { cancelled = true; stopWake(); clearTimeout(retry); socket.close(); };
  }, []);

  /** Marks everything up to this death as read. */
  function open(death: AccountDeath) {
    setDeaths(current => current.filter(entry => entry.accountId !== death.accountId));
    void api.post(`/deaths/${death.accountId}/read`, { until: death.at }).catch(() => undefined);
  }
  return { deaths, open };
}
