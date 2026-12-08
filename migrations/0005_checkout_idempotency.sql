CREATE UNIQUE INDEX IF NOT EXISTS idx_purchases_one_pending_per_customer_music
ON purchases(customer_id, music_id)
WHERE payment_status = 'pending';
