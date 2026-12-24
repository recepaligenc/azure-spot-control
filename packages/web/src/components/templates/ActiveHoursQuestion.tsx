import { Card, Radio, Stack, Text } from '@mantine/core';
import { ScheduleFields, type ScheduleFieldsState } from '../ScheduleFields';

/**
 * The create form's "Set active hours?" question (design §1 point 3, §3.3): shown when the template could not read the
 * box's active hours when it was saved (`schedule` = Not known). The form never creates such a box silently without
 * hours — the person answers once, and a "yes" shows the same control the box page uses.
 */
export type ActiveHoursAnswer = 'yes' | 'no';

export function ActiveHoursQuestion({ reason, answer, onAnswer, fields }: { reason: string; answer: ActiveHoursAnswer | null; onAnswer: (a: ActiveHoursAnswer) => void; fields: ScheduleFieldsState }) {
  return (
    <Card withBorder p="sm" role="group" aria-label="Active hours question">
      <Stack gap="xs">
        <Radio.Group
          label="Set active hours?" value={answer} onChange={(v) => onAnswer(v as ActiveHoursAnswer)}
          description={`The template could not read this box’s active hours when it was saved (${reason}). A box with active hours only runs inside its window.`}
          required
        >
          <Stack gap={6} mt={6}>
            <Radio value="yes" label="Yes — set active hours for the new box" />
            <Radio value="no" label="No — the box starts manually, as usual" description="You can still set active hours later on the box page." />
          </Stack>
        </Radio.Group>
        {answer === 'yes' ? <ScheduleFields f={fields} /> : null}
        {answer === null ? <Text size="xs" role="alert" fw={600}>Choose yes or no before you create the box.</Text> : null}
      </Stack>
    </Card>
  );
}
