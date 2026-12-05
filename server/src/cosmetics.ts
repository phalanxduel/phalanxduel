import type { CardSkinId, MatchCosmetics } from '@phalanxduel/shared';
import { CardSkinIdSchema } from '@phalanxduel/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from './db/index.js';
import { cosmeticProducts, userEntitlements, users } from './db/schema.js';
import type { MatchInstance } from './match-types.js';

export const DEFAULT_CARD_SKIN_ID: CardSkinId = 'default';
export const DUAL_LOOP_CARD_SKIN_ID: CardSkinId = 'dual-loop';
export const DUAL_LOOP_PRODUCT_ID = '51d7b9ca-4cb5-4f29-a7df-13c8b4e0b71f';
export const DUAL_LOOP_PRODUCT_SKU = 'com.phalanxduel.skin_dual_loop';

export const KHN_CARD_SKIN_ID: CardSkinId = 'khn';
export const KHN_PRODUCT_ID = 'a7e1c2d0-1b2a-4c3d-8e4f-100000000001';
export const KHN_PRODUCT_SKU = 'com.phalanxduel.skin_khn';

export const KLEK_CARD_SKIN_ID: CardSkinId = 'klek';
export const KLEK_PRODUCT_ID = 'a7e1c2d0-1b2a-4c3d-8e4f-100000000002';
export const KLEK_PRODUCT_SKU = 'com.phalanxduel.skin_klek';

export const CLAIMABLE_SKIN_PRODUCTS: Record<
  'khn' | 'klek',
  { id: string; sku: string; name: string; description: string }
> = {
  khn: {
    id: KHN_PRODUCT_ID,
    sku: KHN_PRODUCT_SKU,
    name: 'Khn',
    description:
      'Monochrome polka-dot iris, 64-bar radial spectrum ring, and microtonal waveform hairlines.',
  },
  klek: {
    id: KLEK_PRODUCT_ID,
    sku: KLEK_PRODUCT_SKU,
    name: 'Klek',
    description:
      'Industrial charcoal ink with an interlocking Lissajous stereo phase-loop and dot-matrix grid.',
  },
};

const SKIN_SKU_MAP: Partial<Record<CardSkinId, string>> = {
  'dual-loop': DUAL_LOOP_PRODUCT_SKU,
  khn: KHN_PRODUCT_SKU,
  klek: KLEK_PRODUCT_SKU,
};

export function normalizeCardSkinId(value: unknown): CardSkinId {
  const parsed = CardSkinIdSchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_CARD_SKIN_ID;
}

export async function getEquippedCardSkin(userId?: string): Promise<CardSkinId> {
  if (!userId || !db) return DEFAULT_CARD_SKIN_ID;

  try {
    const [user] = await db
      .select({ cardSkinId: users.equippedCardSkin })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    return normalizeCardSkinId(user?.cardSkinId);
  } catch {
    return DEFAULT_CARD_SKIN_ID;
  }
}

export function getMatchCosmetics(match: MatchInstance): MatchCosmetics {
  return [
    { cardSkinId: normalizeCardSkinId(match.players[0]?.cardSkinId) },
    { cardSkinId: normalizeCardSkinId(match.players[1]?.cardSkinId) },
  ];
}

export async function userOwnsCardSkin(userId: string, cardSkinId: CardSkinId): Promise<boolean> {
  if (cardSkinId === DEFAULT_CARD_SKIN_ID) return true;
  if (!db) return false;

  const sku = SKIN_SKU_MAP[cardSkinId];
  if (!sku) return false;

  const [owned] = await db
    .select({ entitlementId: userEntitlements.id })
    .from(userEntitlements)
    .innerJoin(cosmeticProducts, eq(userEntitlements.productId, cosmeticProducts.id))
    .where(and(eq(userEntitlements.userId, userId), eq(cosmeticProducts.sku, sku)))
    .limit(1);

  return Boolean(owned);
}

export async function getOwnedCardSkinIds(userId: string): Promise<CardSkinId[]> {
  if (!db) return [DEFAULT_CARD_SKIN_ID];

  const ownedProducts = await db
    .select({ sku: cosmeticProducts.sku })
    .from(userEntitlements)
    .innerJoin(cosmeticProducts, eq(userEntitlements.productId, cosmeticProducts.id))
    .where(eq(userEntitlements.userId, userId));

  const ownedSkus = new Set(ownedProducts.map((p) => p.sku));
  const result: CardSkinId[] = [DEFAULT_CARD_SKIN_ID];
  for (const [skinId, sku] of Object.entries(SKIN_SKU_MAP) as Array<[CardSkinId, string]>) {
    if (ownedSkus.has(sku)) result.push(skinId);
  }
  return result;
}

export async function claimCardSkin(
  userId: string,
  cardSkinId: 'khn' | 'klek',
): Promise<CardSkinId[]> {
  if (!db) throw new Error('Database not available');

  const productDef = CLAIMABLE_SKIN_PRODUCTS[cardSkinId];
  await db
    .insert(cosmeticProducts)
    .values({
      id: productDef.id,
      sku: productDef.sku,
      name: productDef.name,
      description: productDef.description,
      category: 'card_skin',
      priceCents: 0,
      active: true,
    })
    .onConflictDoNothing();

  const [product] = await db
    .select({ id: cosmeticProducts.id })
    .from(cosmeticProducts)
    .where(eq(cosmeticProducts.sku, productDef.sku))
    .limit(1);

  if (product) {
    await db
      .insert(userEntitlements)
      .values({
        userId,
        productId: product.id,
        transactionId: `claim:${cardSkinId}:${userId}`,
        platform: 'web',
      })
      .onConflictDoNothing();
  }

  return getOwnedCardSkinIds(userId);
}

export async function equipCardSkin(userId: string, cardSkinId: CardSkinId): Promise<boolean> {
  if (!db) throw new Error('Database not available');
  const updated = await db
    .update(users)
    .set({ equippedCardSkin: cardSkinId })
    .where(eq(users.id, userId))
    .returning({ id: users.id });
  return updated.length > 0;
}

export async function awardDualLoopForCompletedMatch(
  userIds: [string | null, string | null],
): Promise<void> {
  if (!db) return;

  const [product] = await db
    .select({ id: cosmeticProducts.id })
    .from(cosmeticProducts)
    .where(eq(cosmeticProducts.sku, DUAL_LOOP_PRODUCT_SKU))
    .limit(1);
  if (!product) return;

  const candidateUserIds = [...new Set(userIds.filter((id): id is string => id !== null))];
  if (candidateUserIds.length === 0) return;

  // Guest/bot matches and test fixtures can carry IDs that are not persisted users.
  // Do not let an optional cosmetic award make an otherwise valid match unrecoverable.
  const persistedUsers = await db
    .select({ id: users.id })
    .from(users)
    .where(inArray(users.id, candidateUserIds));

  for (const { id: userId } of persistedUsers) {
    await db
      .insert(userEntitlements)
      .values({
        userId,
        productId: product.id,
        transactionId: `unlock:first-match:${userId}:dual-loop`,
        platform: 'achievement',
      })
      .onConflictDoNothing();
  }
}
