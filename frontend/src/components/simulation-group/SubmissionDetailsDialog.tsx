import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { UI_COLORS } from '@/lib/colors';
import type {
  InstructorSubmissionDetails,
  RecommendationSubmissionEntry,
  SubmissionItemDetail,
} from '@/services/instructorService';

interface SubmissionDetailsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  details: InstructorSubmissionDetails | null;
  dtpSubmissions: string[] | null;
  recommendationSubmissions: RecommendationSubmissionEntry[] | null;
  patientName: string;
  sessionName: string;
}

function SimilarityScore({ score }: { score: number | null }) {
  return (
    <span
      className="inline-flex items-center rounded px-2 py-1 text-xs font-medium"
      title="Cosine similarity score from the automated matching step"
      style={{ backgroundColor: '#EEF2FF', color: '#3730A3' }}
    >
      Similarity: {score === null ? 'Not recorded' : score.toFixed(4)}
    </span>
  );
}

function StatusBadge({ status }: { status: SubmissionItemDetail['status'] | 'addressed' }) {
  const label = status === 'additional'
    ? 'No instructor match'
    : status === 'missed'
      ? 'Not matched'
      : status === 'unscored'
        ? 'No match details'
      : status === 'addressed' ? 'Addressed' : 'Matched';
  const colors = status === 'matched' || status === 'addressed'
    ? { backgroundColor: '#DCFCE7', color: '#166534' }
    : { backgroundColor: '#FEF3C7', color: '#92400E' };

  return (
    <span className="rounded-full px-2 py-1 text-xs font-medium" style={colors}>
      {label}
    </span>
  );
}

function SubmissionComparisonSection({
  title,
  items,
  emptyMessage,
}: {
  title: string;
  items: SubmissionItemDetail[];
  emptyMessage: string;
}) {
  return (
    <section className="space-y-3">
      <h3 className="text-lg font-semibold" style={{ color: UI_COLORS.text.heading }}>{title}</h3>
      {items.length === 0 ? (
        <p className="text-sm italic" style={{ color: UI_COLORS.text.muted }}>{emptyMessage}</p>
      ) : items.map((item, index) => (
        <article
          key={`${item.instructorItemId || item.studentText}-${index}`}
          className="space-y-3 rounded-lg border p-4"
          style={{ borderColor: UI_COLORS.border.default, backgroundColor: UI_COLORS.background.white }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <StatusBadge status={item.status} />
            <SimilarityScore score={item.similarityScore} />
          </div>
          {item.studentText && (
            <div>
              <p className="text-xs font-semibold" style={{ color: UI_COLORS.text.muted }}>Student submission</p>
              <p className="whitespace-pre-wrap text-sm" style={{ color: UI_COLORS.text.heading }}>{item.studentText}</p>
            </div>
          )}
          {item.studentRationale && (
            <div>
              <p className="text-xs font-semibold" style={{ color: UI_COLORS.text.muted }}>Student rationale</p>
              <p className="whitespace-pre-wrap text-sm" style={{ color: UI_COLORS.text.heading }}>{item.studentRationale}</p>
            </div>
          )}
          {item.instructorText && (
            <div>
              <p className="text-xs font-semibold" style={{ color: UI_COLORS.text.muted }}>
                {item.status === 'matched' ? 'Matched instructor item' : 'Instructor item'}
              </p>
              <p className="whitespace-pre-wrap text-sm" style={{ color: UI_COLORS.text.heading }}>{item.instructorText}</p>
            </div>
          )}
          {item.rationaleRating && (
            <p className="text-sm" style={{ color: UI_COLORS.text.body }}>
              <span className="font-medium">Rationale: </span>
              {item.rationaleRating.replaceAll('_', ' ')}
              {item.rationaleExplanation ? ` — ${item.rationaleExplanation}` : ''}
            </p>
          )}
        </article>
      ))}
    </section>
  );
}

export function SubmissionDetailsDialog({
  open,
  onOpenChange,
  details,
  dtpSubmissions,
  recommendationSubmissions,
  patientName,
  sessionName,
}: SubmissionDetailsDialogProps) {
  const dtpItems = [...(details?.dtps || [])];
  for (const submission of dtpSubmissions || []) {
    if (!dtpItems.some((item) => item.studentText.trim() === submission.trim())) {
      dtpItems.push({
        status: 'unscored',
        studentText: submission,
        instructorText: '',
        similarityScore: null,
      });
    }
  }

  const recommendationItems = (details?.recommendations || []).map((item) => ({
    ...item,
    studentRationale: item.studentText
      ? recommendationSubmissions?.find((submission) =>
          submission.recommendation.trim() === item.studentText.trim()
        )?.rationale
      : undefined,
  }));
  for (const submission of recommendationSubmissions || []) {
    if (!recommendationItems.some((item) => item.studentText.trim() === submission.recommendation.trim())) {
      recommendationItems.push({
        status: 'unscored',
        studentText: submission.recommendation,
        studentRationale: submission.rationale,
        instructorText: '',
        similarityScore: null,
      });
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-4xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle style={{ color: UI_COLORS.text.heading }}>Submission Details</DialogTitle>
          <DialogDescription style={{ color: UI_COLORS.text.body }}>
            {patientName} · {sessionName}. Similarity scores are cosine similarity values from the automated matching step, not grades.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-6">
          <section className="space-y-3">
            <h3 className="text-lg font-semibold" style={{ color: UI_COLORS.text.heading }}>Key questions and student responses</h3>
            {!details?.keyQuestions.length ? (
              <p className="text-sm italic" style={{ color: UI_COLORS.text.muted }}>No key-question matching details are available.</p>
            ) : details.keyQuestions.map((question, index) => (
              <article
                key={question.questionId || `${question.questionText}-${index}`}
                className="space-y-3 rounded-lg border p-4"
                style={{ borderColor: UI_COLORS.border.default, backgroundColor: UI_COLORS.background.white }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-medium" style={{ color: UI_COLORS.text.heading }}>{question.questionText || 'Question text unavailable'}</p>
                  <StatusBadge status={question.addressed ? 'addressed' : 'missed'} />
                </div>
                {question.studentMatches.length === 0 ? (
                  <p className="text-sm italic" style={{ color: UI_COLORS.text.muted }}>
                    No student response was matched to this question.
                  </p>
                ) : question.studentMatches.map((match, matchIndex) => (
                  <div key={`${match.studentText}-${matchIndex}`} className="border-l-2 pl-3" style={{ borderColor: UI_COLORS.border.default }}>
                    <p className="whitespace-pre-wrap text-sm" style={{ color: UI_COLORS.text.body }}>{match.studentText}</p>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <SimilarityScore score={match.similarityScore} />
                      {match.confidenceTier && (
                        <span className="text-xs capitalize" style={{ color: UI_COLORS.text.muted }}>
                          {match.confidenceTier} confidence
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </article>
            ))}
          </section>

          <SubmissionComparisonSection
            title="Drug therapy problems"
            items={dtpItems}
            emptyMessage="No DTP comparison details are available."
          />
          <SubmissionComparisonSection
            title="Recommendations"
            items={recommendationItems}
            emptyMessage="No recommendation comparison details are available."
          />
        </div>
      </DialogContent>
    </Dialog>
  );
}
