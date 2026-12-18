Advisory rule review — not a test result, security approval, or proof of correctness.
{% if skipped %}Review skipped: {{ reason }}. No compliance conclusion was reached.{% else %}{% for verdict in verdicts %}
- {{ verdict.label }}: {{ verdict.id }} ({{ verdict.source }}), scoped files: {{ verdict.files }}.
{% endfor %}{% endif %}
No files were changed by this review. Findings require inspection; they do not authorize additional work.

Review ID: {{ reviewId }}. Feedback is explicit via `omp rule-review feedback`; this report never starts a repair turn.
