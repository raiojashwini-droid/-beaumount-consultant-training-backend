-- Additive ClientRole enum extension for LMS learner access (D1-MP2).
-- Preserves all existing ct_memberships rows and existing ClientRole values.
-- Reversible only when no ct_memberships rows use 'client_learner':
--   ALTER TABLE `ct_memberships` MODIFY COLUMN `role`
--     ENUM('client_admin','client_director','client_manager','client_training_coordinator') NOT NULL;

ALTER TABLE `ct_memberships`
  MODIFY COLUMN `role` ENUM(
    'client_admin',
    'client_director',
    'client_manager',
    'client_training_coordinator',
    'client_learner'
  ) NOT NULL;
