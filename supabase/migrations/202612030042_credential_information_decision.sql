-- Keep the final explanation with each exchange, even after later reviews.
alter table private.credential_information add column decision_note text;
alter table private.credential_information add constraint information_decision_note_length
 check(decision_note is null or length(decision_note) between 3 and 2000);
