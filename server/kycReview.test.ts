import test from 'node:test';
import assert from 'node:assert/strict';

interface TestProfile {
  id: string;
  fullName: string;
  kycStatus: 'not_submitted' | 'pending' | 'approved' | 'rejected';
}

interface TestSubmission {
  id: string;
  userId: string;
  status: 'pending' | 'approved' | 'rejected';
  sanctionsStatus: 'pending' | 'clear' | 'flagged';
}

function deriveEffectiveKycStatus(profile: TestProfile, submissions: TestSubmission[]): 'not_submitted' | 'pending' | 'approved' | 'rejected' {
  const sub = submissions.find((s) => s.userId === profile.id);
  if (!sub) {
    return profile.kycStatus === 'pending' ? 'not_submitted' : profile.kycStatus;
  }
  return sub.status;
}

test('KYC status derivation: customers without actual submission default to not_submitted', () => {
  const profile: TestProfile = {
    id: 'user-001',
    fullName: 'Bret Anthony Joines',
    kycStatus: 'pending', // unsubmitted profile state
  };
  const submissions: TestSubmission[] = [];

  const effective = deriveEffectiveKycStatus(profile, submissions);
  assert.equal(effective, 'not_submitted', 'Unsubmitted profile must not show pending review');
});

test('KYC status transitions: pending submission, approval, and rejection reflect submission records', () => {
  const profile: TestProfile = {
    id: 'user-002',
    fullName: 'Jane Doe',
    kycStatus: 'not_submitted',
  };
  const submissions: TestSubmission[] = [];

  // 1. Customer submits KYC -> creates pending submission
  submissions.push({
    id: 'sub-201',
    userId: 'user-002',
    status: 'pending',
    sanctionsStatus: 'pending',
  });
  assert.equal(deriveEffectiveKycStatus(profile, submissions), 'pending');

  // 2. Admin approves KYC
  submissions[0].status = 'approved';
  submissions[0].sanctionsStatus = 'clear';
  assert.equal(deriveEffectiveKycStatus(profile, submissions), 'approved');

  // 3. Admin rejects KYC
  submissions[0].status = 'rejected';
  assert.equal(deriveEffectiveKycStatus(profile, submissions), 'rejected');
});
