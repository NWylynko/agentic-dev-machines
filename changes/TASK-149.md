change
A Pi bot that wakes after its prompt cache has expired (5 min on Anthropic and OpenAI, 20 min on xAI) now starts a new conversation instead of resending its whole history, taking its goals, loops and pending wakeup along. The old conversation stays in /resume.
