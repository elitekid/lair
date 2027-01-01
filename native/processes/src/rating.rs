use napi::bindgen_prelude::Float64Array;
use napi_derive::napi;

#[allow(dead_code)]
mod constants {
    include!(concat!(env!("OUT_DIR"), "/rating_limits.rs"));
    pub(super) const STALE: f64 = LIMIT_STALE_MS;
}

#[allow(warnings)]
mod kernel {
    include!(concat!(env!("OUT_DIR"), "/rating.rs"));
}

#[napi]
pub struct ProcessDecisions {
    state: kernel::DecisionState,
}

#[napi(object)]
pub struct AccountInput {
    pub text: String,
    pub values: Float64Array,
    pub models: String,
    pub checking: bool,
    pub checked: f64,
    pub attempted: f64,
}

#[napi(object)]
pub struct SendPick {
    pub account: String,
    pub from_name: String,
    pub to_name: String,
    pub scope: String,
    pub scoped: bool,
    pub switched: bool,
    pub refresh: bool,
}

#[napi(object)]
pub struct RecoveryPick {
    pub group: u32,
    pub account: String,
    pub action: u32,
}

#[napi(object)]
pub struct ScheduleRemedy {
    pub group: u32,
    pub account: String,
    pub code: u32,
}

#[napi(object)]
pub struct SchedulePick {
    pub group: u32,
    pub model: u32,
    pub account: String,
    pub scope: String,
    pub reason: u32,
    pub reset: f64,
    pub blocked: bool,
    pub moved: bool,
    pub switched: bool,
    pub credit: bool,
    pub refresh: Vec<u32>,
    pub remedies: Vec<ScheduleRemedy>,
}

#[napi]
impl ProcessDecisions {
    #[napi(constructor)]
    pub fn new(aliases: String, windows: String) -> Self {
        Self { state: kernel::open_decisions(&aliases, &windows) }
    }

    #[napi]
    pub fn replace_accounts(&mut self, rows: Vec<AccountInput>) {
        let rows: Vec<_> = rows.into_iter().map(|r| kernel::AccountInput {
            text: r.text, values: r.values.to_vec(), models: r.models, checking: r.checking,
            checked: r.checked, attempted: r.attempted,
        }).collect();
        kernel::replace_accounts(&mut self.state, &rows);
    }

    #[napi]
    pub fn upsert_account(&mut self, row: AccountInput) {
        kernel::upsert_account(&mut self.state, &row.text, &row.values, &row.models,
            row.checking, row.checked, row.attempted);
    }

    #[napi]
    pub fn remove_account(&mut self, engine: String, account: String) {
        kernel::remove_account(&mut self.state, &engine, &account);
    }

    #[napi]
    pub fn replace_settings(&mut self, text: String, enabled: bool, fallback: bool) {
        kernel::replace_settings(&mut self.state, &text, enabled, fallback);
    }

    #[napi]
    pub fn switch_enabled(&self) -> bool {
        kernel::switch_enabled(&self.state)
    }

    #[napi]
    pub fn candidate_bits(&self, engine: String, account: String) -> u32 {
        kernel::candidate_bits(&self.state, &engine, &account) as u32
    }

    #[napi]
    pub fn candidates(&self, engine: String, accounts: Vec<String>, preferred: String, mode: u32) -> Vec<u32> {
        kernel::candidates(&self.state, &engine, &accounts, &preferred, mode.into())
            .into_iter().map(|v| v as u32).collect()
    }

    #[napi]
    pub fn listed_model(&mut self, engine: String, id: String, mode: u32, text: String) -> i32 {
        kernel::listed_model(&mut self.state, &engine, &id, mode.into(), &text) as i32
    }

    #[napi]
    pub fn read_limit(&mut self, text: String, data: Float64Array, now: f64, credit: bool, mode: u32) -> u32 {
        kernel::read_limit(&mut self.state, &text, &data, now, credit, mode.into()) as u32
    }

    #[napi]
    pub fn account_reset(&self, engine: String, account: String, now: f64) -> f64 {
        kernel::account_reset(&self.state, &engine, &account, now)
    }

    #[napi]
    pub fn credit_engine(&self, engine: String) -> bool {
        kernel::credit_engine(&engine)
    }

    #[napi]
    pub fn account_spend(&mut self, engine: String, account: String, now: f64) -> u32 {
        kernel::account_spend(&mut self.state, &engine, &account, now) as u32
    }

    #[napi]
    pub fn role_single(&self, count: u32, check: bool, preferred: bool) -> i32 {
        kernel::role_single(count.into(), check, preferred) as i32
    }

    #[napi]
    pub fn engine_order(&self, origin: String, names: Vec<String>) -> Vec<u32> {
        kernel::engine_order(&origin, &names).into_iter().map(|i| i as u32).collect()
    }

    #[napi]
    pub fn schedule_order(&self, override_mode: i32) -> Vec<u32> {
        kernel::schedule_order(&self.state, override_mode.into()).into_iter().map(|i| i as u32).collect()
    }

    #[napi]
    pub fn rate_snapshot(&mut self, engine: String, model: String, now: f64, text: String,
        data: Float64Array, models: String) -> Float64Array {
        kernel::rate_snapshot(&mut self.state, &engine, &model, now, &text, &data, &models, constants::STALE).into()
    }

    #[napi]
    pub fn rate_groups(&mut self, text: String, fields: Float64Array, excluded: Vec<String>) -> Float64Array {
        kernel::rate_groups(&mut self.state, &text, &fields, &excluded, constants::STALE).into()
    }

    #[napi]
    pub fn pick_send(&mut self, engine: String, account: String, model: String, effort: String, speed: String,
        now: f64, interval: f64) -> Option<SendPick> {
        kernel::pick_send(&mut self.state, &engine, &account, &model, &effort, &speed, now, interval, constants::STALE)
            .map(|p| SendPick { account: p.account, from_name: p.from_name, to_name: p.to_name, scope: p.scope,
                scoped: p.scoped, switched: p.switched, refresh: p.refresh })
    }

    #[napi]
    pub fn recovery(&mut self, text: String, groups: u32, history: Vec<String>, quota: bool,
        effort: String, speed: String, now: f64) -> Vec<RecoveryPick> {
        kernel::recovery(&mut self.state, &text, groups.into(), &history, quota, &effort, &speed, now, constants::STALE)
            .into_iter().map(|p| RecoveryPick { group: p.group as u32, account: p.account, action: p.action as u32 }).collect()
    }

    #[napi]
    pub fn schedule(&mut self, first: String, text: String, fields: Float64Array, tier: bool,
        pinned: bool, now: f64) -> Option<SchedulePick> {
        kernel::schedule(&mut self.state, &first, &text, &fields, tier, pinned, now, constants::STALE)
            .map(|p| SchedulePick {
                group: p.group as u32, model: p.model as u32, account: p.account, scope: p.scope,
                reason: p.reason as u32, reset: f64::from_bits(p.reset), blocked: p.blocked, moved: p.moved,
                switched: p.switched, credit: p.credit,
                refresh: p.refresh.into_iter().map(|i| i as u32).collect(),
                remedies: p.remedies.into_iter().map(|r| ScheduleRemedy {
                    group: r.group as u32, account: r.account, code: r.code as u32,
                }).collect(),
            })
    }
}

#[napi]
pub fn start_rules() -> Vec<u32> {
    kernel::start_rules().into_iter().chain(recovery::credit_rules()).map(|v| v as u32).collect()
}

#[napi]
pub fn refresh_due(unusable: bool, metered: bool, checking: bool, checked: f64, attempted: f64, now: f64, interval: f64) -> bool {
    kernel::refresh_due(unusable, metered, checking, checked, attempted, now, constants::STALE, interval)
}

#[napi]
pub fn tier_order(tier: String, ids: Vec<napi::bindgen_prelude::Unknown<'_>>, folded: Vec<String>) -> napi::Result<Vec<u32>> {
    let ids = ids.into_iter().map(super::models::field_string).collect::<napi::Result<Vec<_>>>()?;
    Ok(kernel::tier_order(&tier, &ids, &folded).into_iter().map(|v| v as u32).collect())
}

#[allow(warnings)]
mod recovery {
    include!(concat!(env!("OUT_DIR"), "/recovery.rs"));
}

#[napi]
pub fn recovery_carried(rows: Vec<u32>) -> Vec<u32> {
    let rows: Vec<i64> = rows.into_iter().map(i64::from).collect();
    recovery::carried(&rows).into_iter().map(|v| v as u32).collect()
}

#[napi]
pub fn recovery_delivery(rows: Vec<u32>, ids: Vec<u32>, maximum: u32, limit: u32) -> Vec<u32> {
    let rows: Vec<i64> = rows.into_iter().map(i64::from).collect();
    let ids: Vec<i64> = ids.into_iter().map(i64::from).collect();
    recovery::delivery(&rows, &ids, maximum.into(), limit.into()).into_iter().map(|v| v as u32).collect()
}

#[napi]
pub fn recovery_eligible(last: bool, status: String, failure: String, temporary: bool, unsaved: bool, copied: bool) -> bool {
    recovery::eligible(last, &status, &failure, temporary, unsaved, copied)
}

#[napi]
pub fn recovery_effort(effort: napi::bindgen_prelude::Unknown<'_>, choices: Vec<napi::bindgen_prelude::Unknown<'_>>) -> napi::Result<bool> {
    let choices = choices.into_iter().map(super::models::field_string).collect::<napi::Result<Vec<_>>>()?;
    Ok(recovery::effort_allowed(&super::models::field_string(effort)?, &choices))
}
