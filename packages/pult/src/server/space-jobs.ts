import type { PultDb } from "./db.js";
import { getPersonBySub, listSpaceIds, type HubDb } from "./hub.js";
import type { Spaces } from "./spaces.js";

export type SpaceJobSource = {
  hub: HubDb;
  spaces: Spaces;
  ownerSub: string;
  onError?: (error: unknown, spaceId: string) => void;
};

export type SpaceTarget = {
  spaceId: string;
  db: PultDb;
  isOwner: boolean;
};

export type SpaceOpenFailure = { spaceId: string; error: unknown };

/**
 * Открыть базы всех пространств из hub. Ошибка одного пространства не мешает
 * остальным: она возвращается отдельным списком, а не бросается наружу.
 */
export function openSpaceTargets(source: {
  hub: HubDb;
  spaces: Spaces;
  ownerSub: string;
}): { targets: SpaceTarget[]; failures: SpaceOpenFailure[] } {
  const ownerSpaceId = getPersonBySub(source.hub, source.ownerSub)?.spaceId ?? null;
  const targets: SpaceTarget[] = [];
  const failures: SpaceOpenFailure[] = [];
  for (const spaceId of listSpaceIds(source.hub)) {
    try {
      targets.push({
        spaceId,
        db: source.spaces.open(spaceId),
        isOwner: spaceId === ownerSpaceId,
      });
    } catch (error) {
      failures.push({ spaceId, error });
    }
  }
  return { targets, failures };
}

/**
 * Выполнить задачу по всем пространствам параллельно и изолированно: ошибка
 * открытия или работы одного пространства уходит в onError и не мешает другим.
 */
export async function runForAllSpaces(
  source: SpaceJobSource,
  task: (target: SpaceTarget) => void | Promise<void>,
): Promise<void> {
  const { targets, failures } = openSpaceTargets(source);
  for (const failure of failures) source.onError?.(failure.error, failure.spaceId);
  await Promise.allSettled(
    targets.map(async (target) => {
      try {
        await task(target);
      } catch (error) {
        source.onError?.(error, target.spaceId);
      }
    }),
  );
}
