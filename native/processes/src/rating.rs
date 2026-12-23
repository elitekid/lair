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

#[napi]
impl ProcessDecisions {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self { state: kernel::open_decisions() }
    }

    #[napi]
    pub fn replace(&mut self, index: u32, text: String, data: Float64Array) -> u32 {
        kernel::replace_decision(&mut self.state, index.into(), &text, &data) as u32
    }

    #[napi]
    pub fn replace_tokens(&mut self, slots: Float64Array, text: String, count: u32) {
        kernel::replace_tokens(&mut self.state, &slots, &text, count.into(), 0, &[]);
    }

    #[napi]
    pub fn bind_models(&mut self, account: u32, models: u32) {
        kernel::bind_models(&mut self.state, account.into(), models.into());
    }

    #[napi]
    pub fn model_choice(&self, list: u32, engine: u32, id: u32, mode: u32) -> f64 {
        kernel::model_choice(&self.state, list.into(), engine.into(), id.into(), mode.into()) as f64
    }

    #[napi]
    pub fn limit_blocks(&self, index: u32, now: f64, credit_use: bool, mode: u32) -> u32 {
        kernel::limit_blocks(&self.state, index.into(), now, credit_use, mode.into()) as u32
    }

    #[napi]
    pub fn reset_time(&self, index: u32, now: f64) -> f64 {
        kernel::reset_time(&self.state, index.into(), now)
    }

    #[napi]
    pub fn schedule_engine(&self, engine: u32) -> bool {
        kernel::schedule_engine(&self.state, engine.into())
    }

    #[napi]
    pub fn spend_state(&self, engine: u32, index: u32, now: f64) -> i32 {
        kernel::spend_state(&self.state, engine.into(), index.into(), now) as i32
    }

    #[napi]
    pub fn engine_positions(&mut self, mut data: Float64Array, changes: u32, count: u32, prefix: u32) -> u32 {
        kernel::engine_positions(&mut self.state, unsafe { data.as_mut() }, changes.into(), count.into(), prefix.into()) as u32
    }

    #[napi]
    pub fn role_single(&self, count: u32, check: bool, preferred: bool) -> i32 {
        kernel::role_single(count.into(), check, preferred) as i32
    }

    #[napi]
    pub fn decide(&self, mut data: Float64Array, groups: u32, excluded: u32) -> i32 {
        kernel::decide(&self.state, unsafe { data.as_mut() }, groups.into(), constants::STALE, excluded.into()) as i32
    }

    #[napi]
    pub fn decide_fresh(
        &mut self, mut data: Float64Array, groups: u32, excluded: u32,
        text: String, count: u32, offset: u32,
    ) -> i32 {
        kernel::decide_fresh(
            &mut self.state, unsafe { data.as_mut() }, groups.into(), excluded.into(),
            &text, count.into(), offset.into(), &[], constants::STALE,
        ) as i32
    }

    #[napi]
    pub fn steps(&self, mut data: Float64Array, engine: u32, mode: u32, now: f64) -> u32 {
        kernel::steps(&self.state, unsafe { data.as_mut() }, engine.into(), mode.into(), now) as u32
    }
}
