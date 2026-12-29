/**
 * Finds out that an account died, and why.
 *
 * The bot reports the death itself (health 0), so every cause is noticed. The
 * reason comes from the server's own line next to it, whatever it says:
 *
 *   [HugoSMP] Du bist aus der Welt gefallen.
 *   [HugoSMP] Du wurdest von Alex getötet.
 *
 * A line that clearly speaks of the account's own death counts on its own too,
 * because a server can revive a player before the health ever reaches 0.
 */
const PREFIX = /^(?:\[[^\]]{1,32}\]|<[^>]{1,32}>)\s*/;
/** "Du …" lines about dying. "Du hast X getötet" is about somebody else's death. */
const DEATH = new RegExp("^(?:du|dich|dir|dein|you)\\b.*(?:" + [
  "getötet", "umgebracht", "ermordet", "gestorben", "verstorben", "verendet", "gekillt", "zu tode", "in den tod", "den tod", "dein leben verloren",
  "erschlagen", "erschossen", "abgeschossen", "erstochen", "erstickt", "erdrückt", "zerdrückt", "zerquetscht", "erlegt", "hingerichtet", "ausgelöscht", "niedergestreckt", "vernichtet", "besiegt",
  "ertrunken", "verbrannt", "verbrutzelt", "verglüht", "geröstet", "gebraten", "gegrillt", "geschmolzen", "in flammen auf", "verhungert", "verdurstet", "erfroren", "verdorrt", "vergiftet", "verblutet",
  "aus der welt gefallen", "aus der welt gestoßen", "in die leere", "ins void", "ins nichts gefallen", "aus großer höhe", "abgestürzt", "aufgeschlagen", "hart auf dem boden", "auf den boden",
  "in die luft", "gesprengt", "explodiert", "in stücke", "aufgespießt", "gepfählt", "durchbohrt", "zerstochen", "totgestochen", "zerfleischt", "gefressen", "vom blitz", "in lava", "kinetische energie",
  "were? (?:slain|killed|shot|blown|burnt|pricked|squashed|impaled|frozen|poked|pummeled)", "died", "drowned", "blew up", "fell (?:from|out|off|too)", "burned to death", "suffocated", "starved", "withered away",
].join("|") + ")", "iu");
const OTHERS_DEATH = /^(?:du hast|you have)\b(?!\s+(?:dich|versucht|yourself|dein leben|den tod))/iu;
const TELEPORT = /teleport|\bhome\b|anfrage/iu;
/** Right next to a death, any other "Du …" line is taken as its reason, except for the usual business. */
const NEAR = /^(?:du|dich|you)\b/iu;
const BUSINESS = /\$|verkauft|gekauft|erhalten|erhältst|bekommen|bekommst|gewonnen|verdient|gezahlt|überwiesen|gesetzt|gelöscht|kannst|darfst|musst|getötet|verifiziert|discord|verschoben|kampf|combat/iu;

const NEAR_MS = 3000;
/** The reason can arrive a moment after the death itself. */
const WAIT_MS = 2000;
/** The bot's own report and the server's line are about the same death. */
const SAME_DEATH_MS = 4000;
const MAX_LENGTH = 300;

const strip = (text: string) => text.trim().replace(PREFIX, "").replace(/\s+/g, " ").trim();
export const isDeathMessage = (text: string): boolean => {
  const line = strip(text);
  return DEATH.test(line) && !OTHERS_DEATH.test(line) && !TELEPORT.test(line);
};

export class DeathWatcher {
  private near: { text: string; at: number } | null = null;
  private reportedAt = -Infinity;
  private waiting: ReturnType<typeof setTimeout> | null = null;
  private reason = "";

  constructor(private readonly onDeath: (message: string) => void, private readonly clock = Date.now) {}

  /** Feed one formatting-free server line. */
  line(text: string): void {
    const line = strip(text);
    if (!line) return;
    if (isDeathMessage(line)) { this.report(line); return; }
    if (NEAR.test(line) && !TELEPORT.test(line) && !BUSINESS.test(line)) this.near = { text: line, at: this.clock() };
  }

  /** The bot is dead. `reason` is the game's own text, used when the server says nothing. */
  died(reason?: string): void {
    if (this.clock() - this.reportedAt < SAME_DEATH_MS) return;
    this.reason = reason?.replace(/\s+/g, " ").trim() || this.reason;
    if (this.waiting) return;
    // A line that names the death clearly ends the wait at once.
    this.waiting = setTimeout(() => {
      const near = this.near && this.clock() - this.near.at < NEAR_MS + WAIT_MS ? this.near.text : null;
      this.report(near ?? (this.reason || "Died"));
    }, WAIT_MS);
    this.waiting.unref?.();
  }

  dispose(): void {
    if (this.waiting) clearTimeout(this.waiting);
    this.waiting = null;
  }

  private report(message: string): void {
    this.dispose();
    this.near = null;
    this.reason = "";
    if (this.clock() - this.reportedAt < SAME_DEATH_MS) return;
    this.reportedAt = this.clock();
    this.onDeath(message.slice(0, MAX_LENGTH));
  }
}
