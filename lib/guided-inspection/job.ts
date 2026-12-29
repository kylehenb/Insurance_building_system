/** What the inspector needs to know about the job, kept on the phone. */
export type GuidedJob = {
  id: string
  number: string | null
  address: string | null
  insured: string | null
  insurer: string | null
  lossType: string | null
  claimNumber: string | null
  description: string | null
  date: string | null
}

/** Made up, for trying the app with no job and no sign-in. */
export const PRACTICE: GuidedJob = {
  id: 'practice', number: 'Practice', address: '1 Practice Street', insured: null, insurer: null,
  lossType: null, claimNumber: null, description: 'A made-up job for trying the app. Use any room at home, with any kind of damage.', date: null,
}
