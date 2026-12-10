import { describe, it, expect } from 'vitest';
import { dropRedundantProposals } from '../../src/services/agentOrchestrator';
import { ActionProposal } from '../../src/models/actions';

const create = (taskTitle: string, targetPath = 'Projects/Site.md') => ({ id: taskTitle, type: 'create_task', targetPath, description: '', taskTitle }) as unknown as ActionProposal;

describe('dropRedundantProposals', () => {
	it('drops task creations already covered by a breakdown, and exact duplicates', () => {
		const breakdown = { id: 'd', type: 'decompose_task', targetPath: 'Projects/Site.md', description: '', parentLineNumber: 9, subtasks: [{ title: 'Outline the hero section' }] } as unknown as ActionProposal;
		const out = dropRedundantProposals([breakdown, create('outline the  hero section'), create('Review with [[Priya Shah]]'), create('Review with Priya Shah'), create('Book a room')]);
		expect(out.map(p => p.id)).toEqual(['d', 'Review with [[Priya Shah]]', 'Book a room']);
	});
});
