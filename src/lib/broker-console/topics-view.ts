// Pure views over topic summaries (spec §4.1). Filled by Task 2.
export interface BacklogSample { at: number; value: number | null }
export const subscriptionSampleKey = (fullName: string, subscription: string) => `${fullName}\u0000${subscription}`;
