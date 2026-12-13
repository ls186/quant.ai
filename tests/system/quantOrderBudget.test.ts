import assert from 'node:assert/strict';
import {captureQuantOrderBudget,assessQuantFilledBudget} from '../../src/quant/orderBudget';
import * as budgetModule from '../../src/quant/orderBudget';
const budget=captureQuantOrderBudget({side:'short',quantity:339,multiplier:1,leverage:2,configuredLeverage:5,
 referencePrice:.9031,marginPrice:.90636025,riskPrice:.9031,requestedMarginUsdt:153.84615384615338,
 approvedMarginUsdt:153.84615384615338,configuredMarginUsdt:153.84615384615338,observedAt:1792979156918});
const frozen=JSON.stringify(budget);
assert(Math.abs(budget.plannedMarginUsdt-153.628062375)<1e-10);
const f=assessQuantFilledBudget(budget,{quantity:339,price:.9087289675516225,observedAt:1792979174209});
assert.equal(f.allowed,false);assert(f.exceeded.includes('planned_margin_reserve'));assert(f.exceeded.includes('approved_margin'));
assert(Math.abs(f.actualMarginUsdt-154.02956)<1e-9);assert(f.priceAboveMarginReserveBps>0);
assert.equal(f.executionImplication,'retain_post_fill_rollback');
assert.equal(JSON.stringify(budget),frozen,'Confirmed-fill evidence must not mutate the journaled submission budget');
assert.equal(assessQuantFilledBudget(budget,{quantity:100,price:.9031,observedAt:1792979174209}).allowed,true,'Partial fills use actual filled quantity');
assert.throws(()=>assessQuantFilledBudget(budget,{quantity:340,price:.9031,observedAt:1792979174209}),/数量/);
assert.throws(()=>assessQuantFilledBudget(budget,{quantity:339,price:NaN,observedAt:1792979174209}),/无效/);
assert.throws(()=>captureQuantOrderBudget({...budget,quantity:339,multiplier:0} as any),/无效/);
assert.throws(()=>captureQuantOrderBudget({...budget,riskPrice:undefined} as any),/无效/);
const observe=(budgetModule as any).observeQuantFilledBudget;
assert.equal(typeof observe,'function','Observational metadata errors must not introduce a new order rollback condition');
assert.equal(observe(budget,{quantity:100,price:.9031,observedAt:budget.observedAt-1}).status,'unavailable');
assert.equal(observe(budget,{quantity:340,price:.9031,observedAt:1792979174209}).status,'unavailable');
console.log('PASS exact SUI budget, configured/actual leverage, reserve and cash caps, partial fills, invalid data and immutable submission evidence');
