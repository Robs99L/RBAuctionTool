export type AuctionStatus = "upcoming" | "active" | "ended";

export type Auction = {
  id: string;
  title: string;
  description: string;
  hosts?: string;
  image_url: string | null;
  starting_price: number;
  minimum_increment: number;
  maximum_bid_difference: number | null;
  winner_count: number;
  timer_duration_seconds: number;
  currency: string;
  status: AuctionStatus;
  presentation_selected?: boolean;
  activity_revision?: number;
  starts_at: string | null;
  ends_at: string | null;
  sort_order: number;
  created_at: string;
};

export type Participant = {
  id: string;
  auction_id: string;
  username: string;
  email: string | null;
  created_at: string;
};

export type Bid = {
  id: string;
  auction_id: string;
  participant_id: string;
  amount: number;
  created_at: string;
  username: string;
};

export type BidReceipt = {
  bid_id: string;
  amount: number;
  created_at: string;
  username: string;
};

export type LeaderboardEntry = {
  bid_id: string;
  participant_id: string;
  username: string;
  amount: number;
  created_at: string;
  bidder_rank: number;
  is_winner: boolean;
  is_final: boolean;
};

export type AuctionLiveState = {
  bids: Bid[];
  leaderboard: LeaderboardEntry[];
  participantCount: number;
  participantNames: Record<string, string>;
};

export type AuctionDashboardSnapshot = {
  auction: Auction;
  liveState: AuctionLiveState;
};

export type WinnerPaymentStatus = "pending" | "paid" | "waived";

export type WinnerReportEntry = {
  auction_id: string;
  title: string;
  sort_order: number;
  winner_rank: number;
  participant_id: string;
  username: string;
  email: string;
  winning_amount: number;
  currency: string;
  finalized_at: string;
  payment_status: WinnerPaymentStatus;
  paid_at: string | null;
};
