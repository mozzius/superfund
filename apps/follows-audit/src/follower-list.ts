/**
 * Mirrors a "follows X" label onto a list owned by the labeler account: every
 * labelled follower gets an app.bsky.graph.listitem, and loses it when the
 * label comes off. Driven entirely by the label state in FollowerLabelStore,
 * so it doesn't care whether a change came from the backfill, the firehose or
 * a still-follows check.
 *
 * PDS writes are rate limited per account (5,000 points/hour, 35,000/day;
 * create = 3, delete = 1), so the worker paces itself in points and backs
 * off to the reset time on a 429.
 *
 * Before writing, and again every `importMs`, it walks the labeler repo's
 * listitem records so it knows what's already on the list (items added or
 * removed by hand are picked up, duplicates are deleted).
 */
import type { FollowerOfLabel } from "labeller-client";
import type { FollowerLabelStore } from "./follower-labels.ts";

export interface ListItemRecord {
  rkey: string;
  list: string;
  subject: string;
}

export interface FollowerListDeps {
  /** One page of listitem records in the labeler's repo (all lists). */
  listItemsPage(cursor?: string): Promise<{ items: ListItemRecord[]; cursor?: string }>;
  /** Create a list item; returns its rkey. */
  createItem(list: string, subject: string): Promise<string>;
  deleteItem(rkey: string): Promise<void>;
}

export interface FollowerListOptions {
  /** Re-read the list from the repo this often. */
  importMs: number;
}

export type ListStep = "import" | "create" | "delete" | "idle";

export interface FollowerListStats {
  created: number;
  deleted: number;
  importPages: number;
}

/** PDS write costs, in rate-limit points. */
export const POINTS: Record<"create" | "delete", number> = { create: 3, delete: 1 };

export class FollowerListSyncer {
  readonly #store: FollowerLabelStore;
  readonly #targets: (FollowerOfLabel & { listUri: string })[];
  readonly #deps: FollowerListDeps;
  readonly #opts: FollowerListOptions;
  readonly #now: () => number;
  stats: FollowerListStats = { created: 0, deleted: 0, importPages: 0 };

  constructor(
    store: FollowerLabelStore,
    targets: readonly FollowerOfLabel[],
    deps: FollowerListDeps,
    opts: FollowerListOptions,
    now: () => number = Date.now,
  ) {
    this.#store = store;
    this.#targets = targets.filter((t): t is FollowerOfLabel & { listUri: string } => !!t.listUri);
    this.#deps = deps;
    this.#opts = opts;
    this.#now = now;
  }

  get targets(): readonly (FollowerOfLabel & { listUri: string })[] {
    return this.#targets;
  }

  /** Do one unit of work (one import page or one write). */
  async step(): Promise<ListStep> {
    for (const target of this.#targets) {
      // Wait for a complete label backfill, so an item for a follower we just
      // haven't reached yet isn't mistaken for a stale one and deleted.
      if (this.#store.getBackfill(target.subject).completedAtMs === undefined) continue;

      const imported = await this.#importStep(target);
      if (imported) return "import";

      const [removal] = this.#store.listRemovals(target.subject, 1);
      if (removal) {
        await this.#deps.deleteItem(removal.rkey);
        if (removal.did) this.#store.setListItem(target.subject, removal.did, null, 0);
        else this.#store.removeListExtra(target.subject, removal.rkey);
        this.stats.deleted++;
        return "delete";
      }

      const [did] = this.#store.listAdds(target.subject, 1);
      if (did) {
        const rkey = await this.#deps.createItem(target.listUri, did);
        // Mark it seen by the current import pass so finishing that pass
        // doesn't mistake it for an item that vanished.
        const pass = this.#store.getListImport(target.subject).pass;
        this.#store.setListItem(target.subject, did, rkey, pass);
        this.stats.created++;
        return "create";
      }
    }
    return "idle";
  }

  /** Returns true if it read a page (i.e. an import is under way). */
  async #importStep(target: FollowerOfLabel & { listUri: string }): Promise<boolean> {
    let state = this.#store.getListImport(target.subject);
    if (!state.inProgress) {
      const due =
        state.completedAtMs === undefined || state.completedAtMs + this.#opts.importMs <= this.#now();
      if (!due) return false;
      state = { pass: state.pass + 1, inProgress: true };
      this.#store.saveListImport(target.subject, state);
    }

    const page = await this.#deps.listItemsPage(state.cursor);
    this.stats.importPages++;
    for (const item of page.items) {
      if (item.list !== target.listUri) continue;
      this.#store.recordListItem(target.subject, item.subject, item.rkey, state.pass);
    }
    if (page.cursor && page.items.length) {
      this.#store.saveListImport(target.subject, { ...state, cursor: page.cursor });
    } else {
      const vanished = this.#store.finishListImport(target.subject, state.pass);
      this.#store.saveListImport(target.subject, {
        pass: state.pass,
        inProgress: false,
        completedAtMs: this.#now(),
      });
      console.log(
        `[follower-list] ${target.val} import pass ${state.pass} done; ${vanished} items no longer on the list`,
      );
    }
    return true;
  }
}
