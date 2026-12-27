import bcrypt from 'bcrypt';
import {
  normalizeAllergens,
  type LoginRequest,
  type RegisterRequest,
  type UpdateProfileRequest,
  type UserProfile,
} from '@twiggy/shared';
import type { AppConfig } from '../../config/env.js';
import type { AppRepository, UserRecord } from '../../db/repository.js';
import { AppError } from '../../lib/errors.js';
import {
  computeSessionCsrfToken,
  mintInternalGenieMcpToken,
  signBrowserSessionToken,
  type TokenRevocationStore,
} from '../../lib/tokens.js';

export function toUserProfile(user: UserRecord): UserProfile {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    city: user.city,
    diet: user.diet,
    allergens: user.allergens,
    budgetLimitInr: user.budgetLimitInr,
    defaultAddress: user.defaultAddress,
    defaultLat: user.defaultLat,
    defaultLng: user.defaultLng,
    createdAt: user.createdAt.toISOString(),
    updatedAt: user.updatedAt.toISOString(),
  };
}

export class AuthService {
  private dummyHashPromise: Promise<string> | null = null;
  private readonly bcryptRounds: number;

  constructor(
    private readonly repo: AppRepository,
    private readonly config: AppConfig,
    private readonly revocationStore: TokenRevocationStore,
  ) {
    this.bcryptRounds = config.nodeEnv === 'test' ? 4 : 12;
  }

  private getDummyHash(): Promise<string> {
    if (!this.dummyHashPromise) {
      this.dummyHashPromise = bcrypt.hash('twiggy-timing-equalizer-dummy', this.bcryptRounds);
    }
    return this.dummyHashPromise;
  }

  async register(input: RegisterRequest): Promise<{
    user: UserProfile;
    sessionToken: string;
    csrfToken: string;
  }> {
    const email = input.email.trim().toLowerCase();
    const existing = await this.repo.findUserByEmail(email);
    if (existing) {
      throw new AppError(409, 'CONFLICT', 'Unable to register with this email address.');
    }

    const passwordHash = await bcrypt.hash(input.password, this.bcryptRounds);
    const created = await this.repo.createUser({
      email,
      passwordHash,
      name: input.name.trim(),
      city: input.city ?? null,
      diet: input.diet ?? null,
      allergens: normalizeAllergens(input.allergens ?? []),
      budgetLimitInr: input.budgetLimitInr ?? null,
      defaultAddress: input.defaultAddress?.trim() ?? null,
      defaultLat: input.defaultLat ?? null,
      defaultLng: input.defaultLng ?? null,
    });

    const { token, jti } = signBrowserSessionToken({ id: created.id, email: created.email }, this.config);
    const csrfToken = computeSessionCsrfToken(jti, this.config.csrfSecret);

    return {
      user: toUserProfile(created),
      sessionToken: token,
      csrfToken,
    };
  }

  async login(input: LoginRequest): Promise<{
    user: UserProfile;
    sessionToken: string;
    csrfToken: string;
  }> {
    const email = input.email.trim().toLowerCase();
    const user = await this.repo.findUserByEmail(email);

    // Mitigate email enumeration timing differences by always running bcrypt.compare.
    const candidateHash = user ? user.passwordHash : await this.getDummyHash();
    const passwordMatches = await bcrypt.compare(input.password, candidateHash);

    if (!user || !passwordMatches) {
      throw new AppError(401, 'UNAUTHORIZED', 'Invalid email or password.');
    }

    const { token, jti } = signBrowserSessionToken({ id: user.id, email: user.email }, this.config);
    const csrfToken = computeSessionCsrfToken(jti, this.config.csrfSecret);

    return {
      user: toUserProfile(user),
      sessionToken: token,
      csrfToken,
    };
  }

  logout(sessionJti: string | undefined, sessionExp: number | undefined): void {
    if (sessionJti) {
      this.revocationStore.revoke(sessionJti, sessionExp);
    }
  }

  async getCurrentUser(userId: string): Promise<UserProfile> {
    const user = await this.repo.findUserById(userId);
    if (!user) {
      throw new AppError(404, 'NOT_FOUND', 'User not found.');
    }
    return toUserProfile(user);
  }

  async updateProfile(userId: string, input: UpdateProfileRequest): Promise<UserProfile> {
    const existing = await this.repo.findUserById(userId);
    if (!existing) {
      throw new AppError(404, 'NOT_FOUND', 'User not found.');
    }

    const updatePayload = {
      ...(input.name !== undefined ? { name: input.name.trim() } : {}),
      ...(input.city !== undefined ? { city: input.city } : {}),
      ...(input.diet !== undefined ? { diet: input.diet } : {}),
      ...(input.allergens !== undefined ? { allergens: normalizeAllergens(input.allergens) } : {}),
      ...(input.budgetLimitInr !== undefined ? { budgetLimitInr: input.budgetLimitInr } : {}),
      ...(input.defaultAddress !== undefined
        ? { defaultAddress: input.defaultAddress === null ? null : input.defaultAddress.trim() }
        : {}),
      ...(input.defaultLat !== undefined ? { defaultLat: input.defaultLat } : {}),
      ...(input.defaultLng !== undefined ? { defaultLng: input.defaultLng } : {}),
    };

    const updated = await this.repo.updateUser(userId, updatePayload);
    if (!updated) {
      throw new AppError(404, 'NOT_FOUND', 'User not found.');
    }

    // Server-side invalidation of any pending checkout confirmation if budget, delivery location,
    // diet, or allergens changed so stale quotes cannot authorize mismatched constraints.
    const safetyOrQuoteChanged =
      input.budgetLimitInr !== undefined ||
      input.defaultAddress !== undefined ||
      input.defaultLat !== undefined ||
      input.defaultLng !== undefined ||
      input.diet !== undefined ||
      input.allergens !== undefined;
    if (safetyOrQuoteChanged) {
      await this.repo.invalidateActiveCartConfirmation(userId);
    }

    return toUserProfile(updated);
  }

  mintInternalMcpTokenForUser(userId: string): string {
    return mintInternalGenieMcpToken(userId, this.config);
  }
}
