import type { LarkBotConfig } from "../config.js";
import type { IncomingDocComment } from "../lark/types.js";
import type { TaskRepository } from "./state-store.js";

export function sessionKey(bot: LarkBotConfig, c: IncomingDocComment) {
  const scope = bot.session?.scope ?? "document";
  if (scope === "none" || (scope === "user-document" && !c.senderOpenId))
    return;
  return JSON.stringify([
    bot.engine,
    bot.id,
    bot.appId,
    c.fileToken,
    scope,
    scope === "thread"
      ? c.commentId
      : scope === "user-document"
        ? c.senderOpenId
        : "",
  ]);
}
export class SessionManager {
  constructor(
    private store: TaskRepository,
    private enabled: boolean,
  ) {}
  open(bot: LarkBotConfig, c: IncomingDocComment) {
    const key = this.enabled ? sessionKey(bot, c) : undefined;
    let old = key ? this.store.session(key) : undefined;
    const clear = () => {
      if (key) this.store.forget(key);
    };
    if (
      old &&
      (Date.now() - old.updated >= (bot.session?.ttlHours ?? 72) * 3600000 ||
        old.turns >= (bot.session?.maxTurns ?? 30))
    ) {
      clear();
      old = undefined;
    }
    return {
      id: old?.id,
      clear,
      save: (id?: string) => {
        if (key && id) this.store.remember(key, id);
      },
    };
  }
}
