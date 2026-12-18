<system-notice>
{% if multiple %}{{ jobs | length }} background results are available. Resume your work using the results below.
{% else %}A background result is available. Resume your work using the result below.
{% endif %}
{% for job in jobs %}{% if job.agentId %}Agent{% else %}Background job{% endif %} {% if job.headerLabel %}{{ job.headerLabel }}{% else %}{{ job.jobId }}{% endif %} — {{ job.statusLabel }}
{% if job.execution %}Supervisor{% if job.execution.machine %} · {{ job.execution.machine }}{% endif %} · {% endif %}Job: {{ job.jobId }}
{{ job.result }}{% if job.showAgentUrl %}

Agent: agent://{{ job.agentUrlId }}, history://{{ job.agentUrlId }}{% endif %}{% if job.showHistoryUrl %}

Agent: history://{{ job.agentUrlId }}{% endif %}{% if job.schemaStatus %}

Structured output: {{ job.schemaStatusLabel }}{% if job.schemaError %}: {{ job.schemaError }}{% endif %}{% if job.hasStructuredData %}
- full payload at agent://{{ job.agentUrlId }}, fields via agent://{{ job.agentUrlId }}/<field>[/<index>/…]{% endif %}{% if not job.schemaValid %}{% if job.structuredJson %}
- preview:
```json
{{ job.structuredJson }}
```{% endif %}{% endif %}{% endif %}{% if not loop.last %}
{% endif %}{% endfor %}
</system-notice>
