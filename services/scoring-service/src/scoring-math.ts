export function scoreSheetResponses(
  responses: Record<string, string>,
  answerKey: Record<string, string[]>
) {
  let rawMarks = 0;
  let correctCount = 0;
  let wrongCount = 0;
  let blankCount = 0;

  for (const [qNo, accepted] of Object.entries(answerKey)) {
    if (accepted.includes('DROPPED')) {
      rawMarks += 1;
      correctCount += 1;
      continue;
    }
    const resp = responses[qNo];
    if (!resp || resp === '') {
      blankCount += 1;
    } else if (accepted.includes(resp)) {
      rawMarks += 1;
      correctCount += 1;
    } else {
      rawMarks -= 0.25;
      wrongCount += 1;
    }
  }

  return { rawMarks, correctCount, wrongCount, blankCount };
}
