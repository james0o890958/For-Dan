import type { KycStatus, KycSubmission, Profile } from '../types/domain';

function compareSubmittedAtDesc(a: Pick<KycSubmission, 'submittedAt'>, b: Pick<KycSubmission, 'submittedAt'>): number {
  const ta = Date.parse(a.submittedAt || '');
  const tb = Date.parse(b.submittedAt || '');
  if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) {
    return tb - ta;
  }
  return (b.submittedAt || '').localeCompare(a.submittedAt || '');
}

export function getLatestKycSubmissionsByUser<
  T extends Pick<KycSubmission, 'userId' | 'status' | 'submittedAt'>,
>(submissions: readonly T[]): Map<string, T> {
  const latestByUser = new Map<string, T>();
  for (const sub of submissions) {
    const existing = latestByUser.get(sub.userId);
    if (!existing || compareSubmittedAtDesc(sub, existing) < 0) {
      latestByUser.set(sub.userId, sub);
    }
  }
  return latestByUser;
}

export function deriveEffectiveKycStatus(
  profile: Pick<Profile, 'id' | 'kycStatus'>,
  submissionsOrLatest?:
    | readonly Pick<KycSubmission, 'userId' | 'status' | 'submittedAt'>[]
    | Pick<KycSubmission, 'status'>
    | null
): KycStatus {
  const latest = Array.isArray(submissionsOrLatest)
    ? getLatestKycSubmissionsByUser(submissionsOrLatest).get(profile.id) ?? null
    : (submissionsOrLatest ?? null);

  if (latest) {
    return latest.status;
  }

  return profile.kycStatus === 'pending' ? 'not_submitted' : profile.kycStatus;
}
