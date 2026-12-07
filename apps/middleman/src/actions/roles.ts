/**
 * Who may call each exported server action of the middleman (every function exported by a
 * 'use server' file in this folder), as enforced by the action itself:
 * - public: no session needed;
 * - user: any logged-in wallet, scoped to its own data;
 * - owner: the current OWNER_IDENTITY only.
 *
 * roles.test.ts fails when an action is added without an entry here, or an entry is left for an
 * action that no longer exists, and checks that the owner entries refuse a user session.
 * This file is not a 'use server' module, so nothing in it is callable from the browser.
 */
export type ActionRole = 'public' | 'user' | 'owner'

export const ACTION_ROLES: Record<string, Record<string, ActionRole>> = {
  'ApplicationSettings.ts': {
    GetAppName: 'public',
    getApplicationSettings: 'public',
    GetFullApplicationSettings: 'owner',
    UpsertApplicationSettings: 'owner',
    completeSetup: 'owner',
    RetrieveBlockchainSettings: 'owner',
    RetrieveIndexerNetwork: 'owner',
    ValidateBlockchainRPC: 'owner',
    ValidateRpcEndpoint: 'owner',
    ValidateIndexerUrl: 'owner',
  },
  'Blockchain.ts': {
    GetAccountSequence: 'user',
    SimulateFee: 'user',
    GetSupplierStakingFee: 'user',
  },
  'ImportSuppliers.ts': {
    GetImportRequestMessage: 'user',
    CreateImportAttempt: 'user',
    UpdateImportAttemptStatus: 'user',
    CompleteImportAttempt: 'user',
    CancelPendingImportAttempts: 'user',
    GetExistingNodeAddressesByOwnerAndProvider: 'user',
  },
  'Nodes.ts': {
    GetAllNodes: 'owner',
    CountAllNodes: 'owner',
    GetUserNodes: 'user',
    GetStakedNodesAddress: 'owner',
    GetNode: 'user',
    GetUserStakedSummary: 'user',
    GetAllStakedSummary: 'owner',
    GetOwnerAddresses: 'user',
    GetProviderCount: 'user',
    GetProviderStakes: 'user',
    GetProviderRewards: 'user',
  },
  'NotificationChannels.ts': {
    ListNotificationChannels: 'owner',
    GetNotificationChannel: 'owner',
    CreateNotificationChannel: 'owner',
    UpdateNotificationChannel: 'owner',
    DeleteNotificationChannel: 'owner',
    TestNotificationChannelConfig: 'owner',
    TestNotificationChannel: 'owner',
    ListNotificationEvents: 'user',
    GetNotificationEvent: 'user',
    ListUnviewedNotificationEvents: 'user',
    CountUnviewedNotificationEvents: 'user',
    MarkNotificationEventsViewed: 'user',
    MarkAllNotificationEventsViewed: 'user',
  },
  'Pending.ts': {
    GetPendingState: 'user',
  },
  'Providers.ts': {
    TriggerGovernanceSync: 'owner',
    SyncProvidersFromGovernance: 'owner',
    UpdateProvidersFromSource: 'owner',
    submitProviders: 'owner',
    CountProviders: 'owner',
    // A user gets the trimmed list; ListProviders(true), with the hidden providers, is owner-only.
    ListProviders: 'user',
    GetProviderByIdentity: 'owner',
    UpdateVisibility: 'owner',
    UpdateEnabled: 'owner',
    ListProvidersWithPublicPlans: 'user',
  },
  'Stake.ts': {
    CalculateStakeDistribution: 'user',
    CreateStakeTransaction: 'user',
    CreateSignedMemo: 'user',
  },
  'SupplierChanges.ts': {
    GetRecentChanges: 'user',
    GetSupplierChanges: 'user',
    AcknowledgeChanges: 'user',
    AcknowledgeAllByNode: 'user',
  },
  'Transactions.ts': {
    GetUserTransactions: 'user',
    GetTransactions: 'owner',
    CountTransactions: 'owner',
    CountUserTransactions: 'user',
  },
  'Unstake.ts': {
    GetUnstakeDuration: 'user',
    CreateUnstakeTransaction: 'user',
  },
  'Workflows.ts': {
    ListWorkflows: 'owner',
    GetScheduleHealth: 'owner',
    TerminateWorkflow: 'owner',
    GetWorkflowDetail: 'owner',
    GetWorkflowHistoryJson: 'owner',
    PauseSchedule: 'owner',
    ResumeSchedule: 'owner',
    RecreateSchedule: 'owner',
  },
}
