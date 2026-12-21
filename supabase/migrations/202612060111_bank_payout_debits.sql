-- Negative Stripe payouts debit the bank to cover a negative provider balance.
-- Keep the original signed amount immutable; no money movement is initiated here.
alter table private.bank_payouts drop constraint bank_payouts_amount_check;
alter table private.bank_payouts add constraint bank_payouts_amount_check
 check(amount <> 0);
