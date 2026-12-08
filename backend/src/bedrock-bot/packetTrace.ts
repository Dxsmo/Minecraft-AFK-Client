/**
 * Small, bounded record of the latest packets in both directions. When the
 * transport drops without a disconnect message, it shows whether the server
 * went silent first and what this bot sent just before.
 */
const IGNORED_IN_LIST = new Set(["player_auth_input", "network_stack_latency", "move_entity_delta", "set_entity_motion", "move_entity", "level_sound_event"]);

export class PacketTrace {
  private received: Array<{ name: string; at: number }> = [];
  private sent: Array<{ name: string; at: number }> = [];
  private sentCounts = new Map<string, number>();
  private lastReceivedAt = 0;
  private lastReceivedName = "";

  constructor(private readonly clock = Date.now, private readonly size = 12) {}

  onReceived(name: string): void {
    const at = this.clock();
    this.lastReceivedAt = at; this.lastReceivedName = name;
    if (IGNORED_IN_LIST.has(name)) return;
    this.received.push({ name, at });
    if (this.received.length > this.size) this.received.shift();
  }

  onSent(name: string): void {
    this.sentCounts.set(name, (this.sentCounts.get(name) ?? 0) + 1);
    if (IGNORED_IN_LIST.has(name)) return;
    this.sent.push({ name, at: this.clock() });
    if (this.sent.length > this.size) this.sent.shift();
  }

  /** One console line, e.g. for "RakNet transport closed (reason 22)". */
  describe(): string {
    const now = this.clock();
    const ago = (at: number) => `${((now - at) / 1000).toFixed(1)}s`;
    const list = (items: Array<{ name: string; at: number }>) => items.map(item => `${item.name} (${ago(item.at)})`).join(", ") || "–";
    const counts = [...this.sentCounts].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name, count]) => `${name}×${count}`).join(", ");
    return `Bedrock-Diagnose: letztes Paket vom Server vor ${this.lastReceivedAt ? ago(this.lastReceivedAt) : "–"} (${this.lastReceivedName || "–"}); `
      + `zuletzt empfangen: ${list(this.received)}; zuletzt gesendet: ${list(this.sent)}; gesendet gesamt: ${counts || "–"}`;
  }
}
