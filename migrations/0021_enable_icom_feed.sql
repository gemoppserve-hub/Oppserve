-- Enable collection for the approved ICOM RSS policy added in migration 0020.
UPDATE sources SET enabled = 1
WHERE source_id = 'icom' AND trust_state = 'trusted'
  AND EXISTS (
    SELECT 1 FROM source_collection_policies
    WHERE source_id = 'icom' AND enabled = 1
  );
