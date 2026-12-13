import json, matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
r = json.load(open('results/eval-results.json'))['conditions']
order = ['control', 'sloppy', 'flaky', 'stress']
labels = ['Control', 'Sloppy\nLLM', 'Flaky\nAPI', 'Sloppy\n+ flaky']
fig, ax = plt.subplots(1, 2, figsize=(7.2, 2.5), sharey=True)
for a, key, title in zip(ax, ['composite', 'spa'], ['Composite score', 'Specialty accuracy (SPA)']):
    xs = range(len(order)); w = 0.38
    a.bar([x - w/2 for x in xs], [r[c]['baseline'][key]['mean'] for c in order], w, label='Midterm (single call)', color='#9aa5b1')
    a.bar([x + w/2 for x in xs], [r[c]['multi'][key]['mean'] for c in order], w, label='MECO (multi-agent)', color='#f2b705')
    a.set_xticks(list(xs)); a.set_xticklabels(labels, fontsize=7); a.set_title(title, fontsize=9); a.set_ylim(0, 1.05)
    a.tick_params(axis='y', labelsize=7); a.spines[['top', 'right']].set_visible(False)
ax[0].set_ylabel('Score (0-1)', fontsize=8); ax[0].legend(fontsize=7, frameon=False, loc='lower left')
plt.tight_layout(); plt.savefig('report/figures/results.pdf')
