# Sync decision batch

Use this to present the step 3 decision batch, and any semantic conflict that stops the merge. It changes presentation, not the workflow, approval boundaries, or ledger rules.

The reader should understand a choice without opening the code. Spend words on behavior and consequences.

Give each independent decision a numbered, bold title naming the behavior. Present the whole batch together, with enough space for each decision to stand on its own. A compact table may recap choices after their explanations, but cannot replace them.

For each decision:

1. Explain what upstream now does and what problem it solves. Explain what the fork deliberately does today and why, citing a ledger rule or documented preference when relevant.
2. Describe what happens if the incoming change is merged without adaptation. Include clean textual merges: a silently changed default or shared helper can matter as much as a conflict. Make the consequence concrete for the affected client or workflow.
3. Give realistic, labeled options. For each, say what the user would see, what fork behavior they would keep or lose, and any material maintenance cost. Include removing redundant fork code when upstream replaces it. Offer a hybrid only when it is useful, and identify behavior neither side currently has.
4. Mark the recommended option and explain why it fits the user's established choices. Mention implementation, tests, or documentation only where they clarify the consequence or cost.

Use stable decision numbers and option letters so the user can answer “1A, 2B” or approve all recommendations. A recommendation needs a reason; labels such as “keep fork,” “adopt upstream,” or “compatible” are not explanations. Scale detail to the choice, without inventing extra alternatives to fill a template.

Put the explanations in chat. If an answer tool collects short choices, reuse the same labels after the full explanations are available.

Illustrative decision shape; these are example facts, not current fork policy:

> **1. Working section defaults**
>
> Upstream now enables the Working section by default, so running threads appear together. The fork currently defaults it off and hides its controls. A clean merge would turn the section on while leaving you no visible way to turn it off.
>
> **A. Adopt upstream and restore the controls (recommended).** Working appears by default, and you can disable it in settings on web and mobile. This removes the fork's hidden-control customization and gives you control over the new default. I would update the ledger and user docs to match.
>
> **B. Keep the fork policy.** Working stays off and its controls stay hidden. I would explicitly override the incoming default on both clients; that preserves the current experience but leaves a fork override to maintain.
