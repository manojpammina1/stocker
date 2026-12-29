export type UserRole = "owner" | "friend";

export interface Profile {
  id: string;
  email: string;
  display_name: string | null;
  role: UserRole;
}

export interface ThesisPoint {
  point: string;
  source_url: string;
}

/** Exact cached JSON format for Beginner Company Card ("Explain Like I'm 18"). */
export interface BeginnerCard {
  how_they_make_money: string;
  top_competitors: string[];
  biggest_risk: string;
  bull_case: ThesisPoint[];
  bear_case: ThesisPoint[];
}

export interface TrafficLightItem {
  status: "green" | "yellow" | "red";
  summary: string;
}

export interface TrafficLights {
  growing?: TrafficLightItem;
  profitable?: TrafficLightItem;
  safe_debt?: TrafficLightItem;
  fair_price?: TrafficLightItem;
}

export interface TimeMachinePoint {
  date: string;
  stock_value: number;
  spy_value: number;
}

export interface PeerMetric {
  symbol: string;
  name: string;
  pe_ratio: number | null;
  revenue_growth_pct: number | null;
  operating_margin_pct: number | null;
  debt_to_equity: number | null;
}

export interface EarningsQuarterRow {
  date: string;
  eps_actual: number | null;
  eps_estimated: number | null;
  surprise_pct: number | null;
  pre_5d_pct: number;
  next_day_pct: number;
  window_2d_pct: number;
}

export interface EarningsPlaybook {
  quarters_analyzed: number;
  pre_5d_avg_pct: number | null;
  pre_5d_win_rate: number | null;
  next_day_avg_pct: number | null;
  next_day_win_rate: number | null;
  best_next_day_pct: number | null;
  worst_next_day_pct: number | null;
  window_2d_avg_pct: number | null;
  window_2d_win_rate: number | null;
  worst_window_2d_pct: number | null;
  suggested_approach: string;
  quarters: EarningsQuarterRow[];
}

export interface NextDayModel {
  typical_daily_move_pct: number | null;
  expected_low: number | null;
  expected_high: number | null;
  setup_label: string;
  sample_count: number;
  next_1d_avg_pct: number | null;
  next_1d_win_rate: number | null;
  next_5d_avg_pct: number | null;
  next_5d_win_rate: number | null;
}

export interface MonthSeasonalityPoint {
  month: number;
  label: string;
  avg_pct: number;
  win_rate: number;
  samples: number;
}

export interface MonthlySeasonality {
  months: MonthSeasonalityPoint[];
  positive_months_count: number;
  best_months: string[];
  weak_months: string[];
  current_month_label: string;
  current_month_avg_pct: number;
  current_month_win_rate: number;
  next_month_label: string;
  next_month_avg_pct: number;
  next_month_win_rate: number;
}

export interface TickerFundamentals {
  company_name?: string;
  sector?: string;
  pe_ratio?: number | null;
  sector_pe?: number | null;
  revenue_growth_pct?: number | null;
  operating_margin_pct?: number | null;
  debt_to_equity?: number | null;
  free_cash_flow?: number | null;
  sec_edgar_url?: string;
  peers?: PeerMetric[];
  time_machine?: {
    "1Y"?: TimeMachinePoint[];
    "3Y"?: TimeMachinePoint[];
    "5Y"?: TimeMachinePoint[];
  };
  earnings_playbook?: EarningsPlaybook;
  next_day_model?: NextDayModel;
  monthly_seasonality?: MonthlySeasonality;
}

export interface ScoreBreakdown {
  total_score?: number;
  action_label?: string;
  weights?: {
    fundamentals: number;
    technicals: number;
    valuation: number;
    news: number;
  };
  sub_scores?: {
    fundamentals: number;
    technicals: number;
    valuation: number;
    news: number;
  };
  urgent_risks_14d?: number;
}

export interface SharedTicker {
  symbol: string;
  added_by: string | null;
  status: "hydrating" | "active" | "archived" | "error";
  tag: string | null;
  initial_thesis: string | null;
  last_price: number | null;
  prev_close: number | null;
  extended_price: number | null;
  rsi_14: number | null;
  ma_50: number | null;
  ma_200: number | null;
  high_52w: number | null;
  low_52w: number | null;
  next_earnings_date: string | null;
  conviction_score: number | null;
  score_breakdown: ScoreBreakdown;
  beginner_card: Partial<BeginnerCard>;
  traffic_lights: TrafficLights;
  fundamentals: TickerFundamentals;
  updated_at: string;
}

export interface TickerVote {
  symbol: string;
  user_id: string;
  vote: "add" | "watch" | "pass";
  updated_at?: string;
}

export interface TickerComment {
  id: string;
  symbol: string;
  user_id: string;
  stance: "bull" | "bear" | "question";
  body: string;
  created_at: string;
  profiles?: { display_name: string | null; email: string } | null;
}

export interface NewsEvent {
  id: string;
  symbol: string;
  external_id: string;
  headline: string;
  source: string | null;
  url: string | null;
  published_at: string;
  created_at?: string | null;
  category: "noise" | "catalyst" | "urgent_risk";
  severity_score: number;
  ai_summary: string | null;
  alert_sent: boolean;
}

export interface VirtualTrade {
  id: string;
  user_id: string;
  symbol: string;
  entry_price: number;
  stake_amount: number;
  profit_target_pct: number;
  stop_loss_pct: number;
  target_hold_days: number;
  spy_entry_price: number | null;
  status: "open" | "closed_target" | "closed_stop" | "closed_manual" | "expired";
  exit_price: number | null;
  opened_at: string;
  closed_at: string | null;
  predicted_return_pct?: number | null;
  buy_reason?: string | null;
  factor_snapshot?: Record<string, unknown> | null;
  profiles?: { display_name: string | null; email: string } | null;
}

export interface PortfolioLot {
  id: string;
  user_id: string;
  symbol: string;
  sleeve: "core" | "satellite" | "reserve";
  shares: number;
  original_shares?: number | null;
  entry_price: number;
  acquisition_fees?: number | null;
  purchase_date: string;
  target_weight_pct: number | null;
  profit_target_pct: number | null;
  stop_loss_pct: number | null;
  status: "open" | "closed" | "partial";
  notes: string | null;
}

export interface ValidationLogRow {
  id: string;
  event_time: string;
  market_session: "pre_market" | "regular" | "after_hours" | "closed" | "system";
  symbol: string | null;
  event_type: string;
  trigger_source: string;
  details: Record<string, unknown>;
  expected_vs_actual: string | null;
  accuracy_verified: boolean;
}

export interface SeasonalFactorScores {
  consistency_score?: number;
  seasonal_score?: number;
  trend_score?: number;
  rsi_entry_score?: number;
  above_ma50?: boolean;
  above_ma200?: boolean;
  est_cost_100_usd?: number;
  samples_90d?: number;
  rsi_14?: number | null;
  positive_months_count?: number;
  next_month_win_rate?: number;
  stress_win_rate_90d?: number | null;
  all_year_score?: number;
  season_bucket?: string;
  momentum_12_1_pct?: number | null;
  superinvestor_count?: number;
  quality_momentum_score?: number;
}

export interface SeasonalTop50Pick {
  symbol: string;
  rank: number;
  company_name: string;
  sector: string;
  season_bucket: string;
  last_price: number | null;
  change_1d_pct: number | null;
  return_1y_pct: number | null;
  return_5y_pct: number | null;
  rsi_14: number | null;
  typical_daily_move_pct: number | null;
  all_year_score: number;
  positive_months_count: number;
  best_months: string[];
  weak_months: string[];
  current_month_avg_pct: number | null;
  current_month_win_rate: number | null;
  next_month_avg_pct: number | null;
  next_month_win_rate: number | null;
  next_earnings_date: string | null;
  monthly_seasonality: MonthSeasonalityPoint[];
  earnings_playbook: Partial<EarningsPlaybook>;
  rationale: string | null;
  suggested_hold_days?: number;
  hold_window_label?: string | null;
  buy_reason?: string | null;
  expected_90d_return_pct?: number | null;
  stress_worst_90d_pct?: number | null;
  stress_win_rate_90d?: number | null;
  momentum_12_1_pct?: number | null;
  superinvestor_count?: number;
  superinvestor_names?: string[];
  quality_momentum_score?: number | null;
  factor_scores?: SeasonalFactorScores;
  updated_at: string;
}

export interface SuperInvestorHolding {
  id: string;
  cik: string;
  manager_name: string;
  fund_name: string;
  turnover_style: string;
  filing_date: string | null;
  report_period: string | null;
  symbol: string;
  issuer_name: string;
  cusip: string | null;
  value_usd: number;
  shares: number;
  portfolio_weight_pct: number;
  updated_at: string;
}

export interface MarketRadarEvent {
  id: string;
  external_id: string;
  event_kind: "mover_jump" | "mover_drop" | "volume_surge" | "breaking_news" | "ipo_buzz";
  symbol: string | null;
  company_name: string | null;
  headline: string;
  source: string | null;
  url: string | null;
  change_pct: number | null;
  price: number | null;
  category: "noise" | "catalyst" | "urgent_risk";
  severity_score: number;
  ai_summary: string | null;
  published_at: string;
}

export interface IpoCalendarItem {
  id: string;
  symbol: string | null;
  company_name: string;
  ipo_date: string | null;
  exchange: string | null;
  price_range: string | null;
  shares: number | null;
  status: string | null;
  updated_at: string;
}
