import { ReferenceKickSetup } from '../data/scenarios';

export interface CollectedBroadcast {
  scenarioId: string;
  unlockedAt: number;
  bestStars: 1 | 2 | 3;
  bestStarDistanceM: number;
  bestSimilarityPct: number;
  attempts: number;
  bestShot: ReferenceKickSetup;
}

export interface PlayerProgressState {
  version: 1;
  collection: Record<string, CollectedBroadcast>;
  totalGoals: number;
  currentStreak: number;
  bestStreak: number;
  lastScenarioId: string | null;
  controlMode?: 'swipe' | 'pro' | null;
}

const STORAGE_KEY = 'fk_legends_collection_v1';

export function createEmptyProgress(): PlayerProgressState {
  return {
    version: 1,
    collection: {},
    totalGoals: 0,
    currentStreak: 0,
    bestStreak: 0,
    lastScenarioId: null,
    controlMode: null,
  };
}

function getSafeStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function parseProgressJson(raw: string | null): PlayerProgressState {
  if (!raw) return createEmptyProgress();
  try {
    const parsed = JSON.parse(raw) as Partial<PlayerProgressState>;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.collection !== 'object') {
      return createEmptyProgress();
    }
    const cleanCollection: Record<string, CollectedBroadcast> = {};
    for (const [key, entry] of Object.entries(parsed.collection ?? {})) {
      if (
        entry &&
        typeof entry === 'object' &&
        typeof entry.scenarioId === 'string' &&
        typeof entry.bestStars === 'number' &&
        entry.bestShot &&
        typeof entry.bestShot.power === 'number' &&
        entry.bestShot.aimTarget
      ) {
        cleanCollection[key] = {
          scenarioId: entry.scenarioId,
          unlockedAt: Number(entry.unlockedAt) || Date.now(),
          bestStars: (entry.bestStars >= 3 ? 3 : entry.bestStars >= 2 ? 2 : 1) as 1 | 2 | 3,
          bestStarDistanceM: Number.isFinite(entry.bestStarDistanceM) ? entry.bestStarDistanceM : 1.0,
          bestSimilarityPct: Number.isFinite(entry.bestSimilarityPct) ? entry.bestSimilarityPct : 60,
          attempts: Number.isFinite(entry.attempts) ? entry.attempts : 1,
          bestShot: entry.bestShot,
        };
      }
    }
    return {
      version: 1,
      collection: cleanCollection,
      totalGoals: Number.isFinite(parsed.totalGoals) ? Number(parsed.totalGoals) : 0,
      currentStreak: Number.isFinite(parsed.currentStreak) ? Number(parsed.currentStreak) : 0,
      bestStreak: Number.isFinite(parsed.bestStreak) ? Number(parsed.bestStreak) : 0,
      lastScenarioId: typeof parsed.lastScenarioId === 'string' ? parsed.lastScenarioId : null,
      controlMode:
        parsed.controlMode === 'swipe' || parsed.controlMode === 'pro'
          ? parsed.controlMode
          : null,
    };
  } catch {
    return createEmptyProgress();
  }
}

export class ProgressStore {
  private state: PlayerProgressState;

  constructor() {
    this.state = this.load();
  }

  private load(): PlayerProgressState {
    const store = getSafeStorage();
    if (!store) return createEmptyProgress();
    try {
      return parseProgressJson(store.getItem(STORAGE_KEY));
    } catch {
      return createEmptyProgress();
    }
  }

  private save(): void {
    const store = getSafeStorage();
    if (!store) return;
    try {
      store.setItem(STORAGE_KEY, JSON.stringify(this.state));
    } catch {
      // Ignore quota / private browsing failures gracefully
    }
  }

  getState(): PlayerProgressState {
    return this.state;
  }

  getCollected(scenarioId: string): CollectedBroadcast | null {
    return this.state.collection[scenarioId] ?? null;
  }

  getCollectedCount(): number {
    return Object.keys(this.state.collection).length;
  }

  getTotalStars(): number {
    let sum = 0;
    for (const item of Object.values(this.state.collection)) {
      sum += item.bestStars;
    }
    return sum;
  }

  setLastScenario(scenarioId: string): void {
    this.state.lastScenarioId = scenarioId;
    this.save();
  }

  getSavedControlMode(): 'swipe' | 'pro' | null {
    return this.state.controlMode === 'swipe' || this.state.controlMode === 'pro'
      ? this.state.controlMode
      : null;
  }

  setSavedControlMode(mode: 'swipe' | 'pro'): void {
    this.state.controlMode = mode;
    this.save();
  }

  recordMiss(): void {
    this.state.currentStreak = 0;
    this.save();
  }

  recordGoal(
    scenarioId: string,
    stars: 1 | 2 | 3,
    starDistanceM: number,
    similarityPct: number,
    attempts: number,
    shot: ReferenceKickSetup
  ): { isNewUnlock: boolean; isNewBest: boolean; entry: CollectedBroadcast } {
    this.state.totalGoals += 1;
    this.state.currentStreak += 1;
    if (this.state.currentStreak > this.state.bestStreak) {
      this.state.bestStreak = this.state.currentStreak;
    }

    const existing = this.state.collection[scenarioId];
    if (!existing) {
      const entry: CollectedBroadcast = {
        scenarioId,
        unlockedAt: Date.now(),
        bestStars: stars,
        bestStarDistanceM: starDistanceM,
        bestSimilarityPct: similarityPct,
        attempts,
        bestShot: {
          aimTarget: { ...shot.aimTarget },
          strikeOffset: { ...shot.strikeOffset },
          brush: { ...shot.brush },
          footSurface: shot.footSurface,
          power: shot.power,
          seamSeed: shot.seamSeed,
        },
      };
      this.state.collection[scenarioId] = entry;
      this.save();
      return { isNewUnlock: true, isNewBest: true, entry };
    }

    const isBetter =
      stars > existing.bestStars ||
      (stars === existing.bestStars && similarityPct > existing.bestSimilarityPct) ||
      (stars === existing.bestStars &&
        similarityPct === existing.bestSimilarityPct &&
        starDistanceM < existing.bestStarDistanceM);

    if (isBetter) {
      existing.bestStars = stars;
      existing.bestStarDistanceM = starDistanceM;
      existing.bestSimilarityPct = similarityPct;
      existing.bestShot = {
        aimTarget: { ...shot.aimTarget },
        strikeOffset: { ...shot.strikeOffset },
        brush: { ...shot.brush },
        footSurface: shot.footSurface,
        power: shot.power,
        seamSeed: shot.seamSeed,
      };
    }
    this.save();
    return { isNewUnlock: false, isNewBest: isBetter, entry: existing };
  }
}
