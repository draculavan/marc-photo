import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Carrier, RecipeRecord } from "../../shared/contracts";
import {
  getRecipes,
  isAbortError,
  isUnauthorizedError,
  mutateRecipe,
} from "../api/client";
import {
  deleteFilmRoll,
  listFilmRolls,
  type FilmRollRecord,
} from "../lib/history-db";
import { revokeObjectUrlSafe } from "../lib/image-pipeline";
import { triggerTactileTick } from "../lib/tactile";
import { CornerScrew } from "./HardwareBezel";
import { ApertureIcon, CheckIcon, CloseIcon, FilmRollIcon, StarIcon } from "./Icons";

export type DrawerTab = "recipes" | "history";

export interface DrawerD1Props {
  open: boolean;
  initialTab?: DrawerTab;
  hasActiveMaster: boolean;
  onClose: () => void;
  onSelectRecipe: (recipe: RecipeRecord) => void;
  onRequirePhoto: () => void;
  onOpenRoll: (roll: FilmRollRecord) => void;
}

const CARRIER_BADGE: Record<Carrier, string> = {
  film: "FILM",
  digital: "DIGITAL",
  print: "PRINT",
};

function formatRollDate(roll: FilmRollRecord): string {
  if (roll.exif?.dateTimeOriginal) {
    return roll.exif.dateTimeOriginal.replace(
      /^(\d{4}):(\d{2}):(\d{2})/,
      "$1-$2-$3"
    );
  }
  const parsed = new Date(roll.createdAt);
  if (Number.isNaN(parsed.getTime())) {
    return roll.createdAt;
  }
  const y = parsed.getFullYear();
  const m = String(parsed.getMonth() + 1).padStart(2, "0");
  const d = String(parsed.getDate()).padStart(2, "0");
  const hh = String(parsed.getHours()).padStart(2, "0");
  const mm = String(parsed.getMinutes()).padStart(2, "0");
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

export function DrawerD1({
  open,
  initialTab = "recipes",
  hasActiveMaster,
  onClose,
  onSelectRecipe,
  onRequirePhoto,
  onOpenRoll,
}: DrawerD1Props) {
  const [activeTab, setActiveTab] = useState<DrawerTab>(initialTab);

  // Tab 1: Cloud KV Recipes
  const [recipes, setRecipes] = useState<RecipeRecord[]>([]);
  const [recipesLoading, setRecipesLoading] = useState(false);
  const [recipesError, setRecipesError] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [mutatingRecipeId, setMutatingRecipeId] = useState<string | null>(null);

  // Tab 2: Local 20-Roll History
  const [rolls, setRolls] = useState<FilmRollRecord[]>([]);
  const [rollThumbUrls, setRollThumbUrls] = useState<Record<string, string>>({});
  const [rollsLoading, setRollsLoading] = useState(false);
  const [rollsError, setRollsError] = useState<string | null>(null);
  const [deletingRollId, setDeletingRollId] = useState<string | null>(null);

  const thumbUrlsRef = useRef<Record<string, string>>({});

  function revokeThumbUrls() {
    for (const url of Object.values(thumbUrlsRef.current)) {
      revokeObjectUrlSafe(url);
    }
    thumbUrlsRef.current = {};
    setRollThumbUrls({});
  }

  useEffect(() => {
    if (open) {
      setActiveTab(initialTab);
      setRenamingId(null);
      setRecipesError(null);
      setRollsError(null);
    } else {
      revokeThumbUrls();
    }
  }, [open, initialTab]);

  useEffect(() => {
    if (!open) return;
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        onClose();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, onClose]);

  useEffect(() => {
    if (!open || activeTab !== "recipes") return;

    const controller = new AbortController();
    setRecipesLoading(true);
    setRecipesError(null);

    getRecipes(controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) {
          setRecipes(list);
        }
      })
      .catch((err: unknown) => {
        if (
          controller.signal.aborted ||
          isAbortError(err) ||
          isUnauthorizedError(err)
        ) {
          return;
        }
        setRecipesError(
          err instanceof Error && err.message
            ? err.message
            : "读取云端配方失败"
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setRecipesLoading(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [open, activeTab]);

  useEffect(() => {
    if (!open || activeTab !== "history") return;

    let cancelled = false;
    setRollsLoading(true);
    setRollsError(null);

    listFilmRolls()
      .then((list) => {
        if (cancelled) return;
        revokeThumbUrls();
        const nextThumbs: Record<string, string> = {};
        for (const roll of list) {
          if (roll.masterBlob) {
            nextThumbs[roll.id] = URL.createObjectURL(roll.masterBlob);
          }
        }
        thumbUrlsRef.current = nextThumbs;
        setRollThumbUrls(nextThumbs);
        setRolls(list);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setRollsError(
          err instanceof Error && err.message
            ? err.message
            : "读取本机胶卷库失败"
        );
      })
      .finally(() => {
        if (!cancelled) {
          setRollsLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [open, activeTab]);

  useEffect(() => {
    return () => {
      revokeThumbUrls();
    };
  }, []);

  async function handleRenameSubmit(
    event: FormEvent<HTMLFormElement>,
    id: string
  ) {
    event.preventDefault();
    const trimmed = renameDraft.trim();
    if (!trimmed || mutatingRecipeId) return;

    setMutatingRecipeId(id);
    setRecipesError(null);

    try {
      const res = await mutateRecipe({ action: "rename", id, name: trimmed });
      triggerTactileTick();
      setRecipes(res.recipes);
      setRenamingId(null);
    } catch (err) {
      if (!isUnauthorizedError(err)) {
        setRecipesError(
          err instanceof Error && err.message ? err.message : "重命名失败"
        );
      }
    } finally {
      setMutatingRecipeId(null);
    }
  }

  async function handleDeleteRecipe(id: string) {
    if (mutatingRecipeId) return;
    setMutatingRecipeId(id);
    setRecipesError(null);

    try {
      const res = await mutateRecipe({ action: "delete", id });
      triggerTactileTick();
      setRecipes(res.recipes);
      if (renamingId === id) {
        setRenamingId(null);
      }
    } catch (err) {
      if (!isUnauthorizedError(err)) {
        setRecipesError(
          err instanceof Error && err.message ? err.message : "删除配方失败"
        );
      }
    } finally {
      setMutatingRecipeId(null);
    }
  }

  async function handleDeleteRoll(id: string) {
    if (deletingRollId) return;
    setDeletingRollId(id);
    setRollsError(null);

    try {
      await deleteFilmRoll(id);
      triggerTactileTick();
      const oldThumb = thumbUrlsRef.current[id];
      if (oldThumb) {
        revokeObjectUrlSafe(oldThumb);
        delete thumbUrlsRef.current[id];
        setRollThumbUrls({ ...thumbUrlsRef.current });
      }
      setRolls((prev) => prev.filter((item) => item.id !== id));
    } catch (err) {
      setRollsError(
        err instanceof Error && err.message ? err.message : "删除胶卷记录失败"
      );
    } finally {
      setDeletingRollId(null);
    }
  }

  function handleRecipeRowTap(recipe: RecipeRecord) {
    triggerTactileTick();
    if (!hasActiveMaster) {
      onRequirePhoto();
      return;
    }
    onSelectRecipe(recipe);
  }

  if (!open) {
    return null;
  }

  return (
    <div className="fixed inset-0 z-50 flex flex-col justify-end">
      {/* Backdrop */}
      <button
        type="button"
        aria-label="关闭胶卷与配方抽屉"
        onClick={onClose}
        className="absolute inset-0 bg-black/74 backdrop-blur-[2px]"
      />

      {/* Half-Screen Leica Anodized Matte-Black Drawer with Brass Latch */}
      <section
        role="dialog"
        aria-modal="true"
        aria-label="胶卷与云端配方盒"
        className="leica-deck relative z-10 flex max-h-[72dvh] min-h-[48dvh] w-full flex-col rounded-t-[10px] border-t border-[#383842] pb-[var(--safe-bottom)] text-[var(--ink-primary)] shadow-[0_-20px_54px_rgba(0,0,0,0.88)]"
      >
        {/* Top Brass Chamfered Pull-Tab Latch + Corner Screws */}
        <div className="relative shrink-0 border-b border-[#24242B] px-3.5 pb-3 pt-4">
          <div
            aria-hidden="true"
            className="leica-brass-plate absolute left-1/2 top-0 h-2 w-24 -translate-x-1/2 -translate-y-1/2 rounded-[2px]"
          />
          <CornerScrew className="absolute left-3 top-2.5" />
          <CornerScrew className="absolute right-3 top-2.5" />

          <div className="mt-1 flex items-center justify-between gap-2">
            <div
              role="tablist"
              aria-label="暗房抽屉分页"
              className="flex items-center gap-1.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "recipes"}
                onClick={() => {
                  triggerTactileTick();
                  setActiveTab("recipes");
                }}
                className={`flex h-9 cursor-pointer items-center gap-1.5 rounded-[5px] px-3 text-[12px] font-medium transition-colors ${
                  activeTab === "recipes"
                    ? "leica-btn-brass"
                    : "leica-btn text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                }`}
              >
                <StarIcon size={13} filled={activeTab === "recipes"} />
                <span>云端暗房配方</span>
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "history"}
                onClick={() => {
                  triggerTactileTick();
                  setActiveTab("history");
                }}
                className={`flex h-9 cursor-pointer items-center gap-1.5 rounded-[5px] px-3 text-[12px] font-medium transition-colors ${
                  activeTab === "history"
                    ? "leica-btn-brass"
                    : "leica-btn text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                }`}
              >
                <FilmRollIcon size={13} />
                <span>本机最近胶卷</span>
              </button>
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label="关闭抽屉"
              className="leica-btn flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-[5px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
            >
              <CloseIcon size={15} />
            </button>
          </div>
        </div>

        {/* Drawer Body */}
        <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-3">
          {activeTab === "recipes" ? (
            <div className="space-y-2.5">
              {!hasActiveMaster ? (
                <p className="rounded-[5px] border border-[var(--accent-amber)]/40 bg-[#19150E] px-3 py-2 text-[11.5px] text-[var(--accent-amber)]">
                  尚未载入原片，点击任意配方将先唤起相册选图。
                </p>
              ) : (
                <p className="font-optic text-[10.5px] tracking-[0.04em] text-[var(--ink-muted)]">
                  点击配方基于 00 RAW 一步直出 2K 母版（最多 100 条）
                </p>
              )}

              {recipesError ? (
                <div
                  role="alert"
                  className="rounded-[5px] border border-[var(--accent-red)]/50 bg-[var(--accent-red)]/12 px-3 py-2 text-[12px] text-[var(--ink-primary)]"
                >
                  {recipesError}
                </div>
              ) : null}

              {recipesLoading ? (
                <div className="flex items-center justify-center gap-2 py-10 text-[12px] text-[var(--ink-muted)]">
                  <ApertureIcon size={18} className="animate-spin text-[var(--accent-amber)]" />
                  <span>正在同步云端暗房配方…</span>
                </div>
              ) : recipes.length === 0 ? (
                <div className="leica-oled rounded-[6px] px-4 py-8 text-center">
                  <p className="text-[12.5px] text-[var(--ink-primary)]">
                    暂无云端暗房配方
                  </p>
                  <p className="mt-1 text-[11px] text-[var(--ink-muted)]">
                    在 V4 母版成片页点击「存为暗房配方」即可跨设备同步。
                  </p>
                </div>
              ) : (
                <ul className="space-y-2">
                  {recipes.map((recipe) => {
                    const isRenaming = renamingId === recipe.id;
                    const busy = mutatingRecipeId === recipe.id;

                    return (
                      <li
                        key={recipe.id}
                        className="rounded-[6px] border border-[#2C2C34] bg-[#0D0D10] p-3 transition-colors hover:border-[var(--accent-amber)]/75 hover:bg-[#19150E]"
                      >
                        {isRenaming ? (
                          <form
                            onSubmit={(e) => void handleRenameSubmit(e, recipe.id)}
                            className="flex items-center gap-1.5"
                          >
                            <input
                              type="text"
                              value={renameDraft}
                              onChange={(e) => setRenameDraft(e.target.value)}
                              maxLength={60}
                              autoFocus
                              disabled={busy}
                              aria-label="新配方名称"
                              className="leica-oled h-8 min-w-0 flex-1 rounded-[4px] px-2.5 text-[12px] text-[var(--ink-primary)] focus:border-[var(--accent-amber)] focus:outline-none"
                            />
                            <button
                              type="submit"
                              disabled={busy || !renameDraft.trim()}
                              className="leica-brass-plate flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-[4px] px-2.5 text-[11.5px] font-semibold disabled:opacity-45"
                            >
                              <CheckIcon size={12} />
                              <span>保存</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => setRenamingId(null)}
                              className="leica-btn h-8 shrink-0 cursor-pointer rounded-[4px] px-2 text-[11.5px] text-[var(--ink-muted)]"
                            >
                              取消
                            </button>
                          </form>
                        ) : (
                          <div className="flex items-center justify-between gap-2">
                            <button
                              type="button"
                              onClick={() => handleRecipeRowTap(recipe)}
                              className="min-w-0 flex-1 cursor-pointer text-left"
                            >
                              <div className="flex items-center gap-2">
                                <span className="truncate text-[13.5px] font-medium text-[var(--ink-primary)]">
                                  {recipe.name}
                                </span>
                                <span className="font-optic shrink-0 rounded-[3px] border border-[var(--accent-amber)]/50 bg-[#1B160D] px-1.5 py-0.5 text-[9.5px] tracking-[0.06em] text-[var(--accent-amber)]">
                                  {CARRIER_BADGE[recipe.carrier]}
                                </span>
                              </div>
                              <p className="mt-0.5 truncate text-[11px] text-[var(--ink-muted)]">
                                {recipe.label}
                              </p>
                            </button>

                            <div className="flex shrink-0 items-center gap-1.5">
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => {
                                  setRenamingId(recipe.id);
                                  setRenameDraft(recipe.name);
                                }}
                                className="leica-btn h-7 cursor-pointer rounded-[4px] px-2.5 text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] disabled:opacity-45"
                              >
                                重命名
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void handleDeleteRecipe(recipe.id)}
                                className="leica-btn h-7 cursor-pointer rounded-[4px] px-2.5 text-[11px] text-[var(--ink-muted)] hover:border-[var(--accent-red)]/65 hover:text-[var(--accent-red)] disabled:opacity-45"
                              >
                                删除
                              </button>
                            </div>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          ) : (
            <div className="space-y-2.5">
              <p className="font-optic text-[10.5px] tracking-[0.04em] text-[var(--ink-muted)]">
                仅保存在本机 IndexedDB（最多保留最近 20 卷，不上传原图）
              </p>

              {rollsError ? (
                <div
                  role="alert"
                  className="rounded-[5px] border border-[var(--accent-red)]/50 bg-[var(--accent-red)]/12 px-3 py-2 text-[12px] text-[var(--ink-primary)]"
                >
                  {rollsError}
                </div>
              ) : null}

              {rollsLoading ? (
                <div className="flex items-center justify-center gap-2 py-10 text-[12px] text-[var(--ink-muted)]">
                  <ApertureIcon size={18} className="animate-spin text-[var(--accent-amber)]" />
                  <span>正在读取本机胶卷库…</span>
                </div>
              ) : rolls.length === 0 ? (
                <div className="leica-oled rounded-[6px] px-4 py-8 text-center">
                  <p className="text-[12.5px] text-[var(--ink-primary)]">
                    暂无本机最近胶卷
                  </p>
                  <p className="mt-1 text-[11px] text-[var(--ink-muted)]">
                    完成母版冲印或直修后会自动收录到此，可随时重新导出或微调。
                  </p>
                </div>
              ) : (
                <ul className="space-y-2">
                  {rolls.map((roll) => {
                    const thumbUrl = rollThumbUrls[roll.id];
                    const deleting = deletingRollId === roll.id;

                    return (
                      <li
                        key={roll.id}
                        className="flex items-center justify-between gap-2.5 rounded-[6px] border border-[#2C2C34] bg-[#0D0D10] p-2.5 transition-colors hover:border-[var(--accent-amber)]/70 hover:bg-[#19150E]"
                      >
                        <button
                          type="button"
                          onClick={() => {
                            triggerTactileTick();
                            onOpenRoll(roll);
                          }}
                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left"
                        >
                          <div className="h-12 w-12 shrink-0 overflow-hidden rounded-[4px] border border-[#2C2C34] bg-[#161619]">
                            {thumbUrl ? (
                              <img
                                src={thumbUrl}
                                alt={`${roll.label} 缩略图`}
                                className="h-full w-full object-cover"
                              />
                            ) : null}
                          </div>

                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate text-[13px] font-medium text-[var(--ink-primary)]">
                                {roll.label}
                              </span>
                              <span className="font-optic shrink-0 rounded-[3px] border border-[var(--accent-amber)]/50 bg-[#1B160D] px-1.5 py-0.5 text-[9.5px] text-[var(--accent-amber)]">
                                {roll.tier}
                              </span>
                            </div>
                            <p className="font-optic mt-0.5 truncate text-[10.5px] text-[var(--ink-muted)]">
                              {formatRollDate(roll)} · {roll.aspectRatio}
                            </p>
                          </div>
                        </button>

                        <button
                          type="button"
                          disabled={deleting}
                          onClick={() => void handleDeleteRoll(roll.id)}
                          aria-label={`删除 ${roll.label}`}
                          className="leica-btn h-7 shrink-0 cursor-pointer rounded-[4px] px-2.5 text-[11px] text-[var(--ink-muted)] hover:border-[var(--accent-red)]/65 hover:text-[var(--accent-red)] disabled:opacity-45"
                        >
                          删除
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
