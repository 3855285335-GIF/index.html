-- Performance index for syncEdited() incremental polling (edited_at > since)
CREATE INDEX IF NOT EXISTS idx_messages_edited_at
  ON public.messages (edited_at)
  WHERE edited_at IS NOT NULL;
