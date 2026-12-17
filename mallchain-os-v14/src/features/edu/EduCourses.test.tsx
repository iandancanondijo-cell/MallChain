import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import EduCourses from './EduCourses';
import { store } from '../../store/store';
import { eduApi, type EduCourseDetail, type EduEnrollment, type EduResource } from '../../services/eduApi';

vi.mock('../../services/eduApi', () => ({
  eduApi: {
    listCourses: vi.fn(),
    list: vi.fn(),
    getCourse: vi.fn(),
    createCourse: vi.fn(),
    removeCourse: vi.fn(),
    enrollCourse: vi.fn(),
    completeCourseResource: vi.fn(),
    verifyCertificate: vi.fn(),
    download: vi.fn(),
  },
}));

const RESOURCE_ONE: EduResource = {
  id: 'r1',
  authorId: 'author',
  authorName: 'Author',
  title: 'Resource One',
  description: 'First guide',
  category: 'general',
  fileName: 'one.pdf',
  fileSizeBytes: 1024,
  mimeType: 'application/pdf',
  downloadCount: 0,
  viewCount: 0,
  docId: 'r1',
  previousResourceId: null,
  chain: { status: 'registered', recordId: 'rec1', version: 1 },
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const RESOURCE_TWO: EduResource = {
  ...RESOURCE_ONE,
  id: 'r2',
  title: 'Resource Two',
  description: 'Second guide',
  fileName: 'two.pdf',
};

const COURSE_SUMMARY = {
  id: 'c1',
  authorId: 'author',
  authorName: 'Author',
  title: 'Blockchain 101',
  description: 'Start here',
  category: 'blockchain-basics' as const,
  resourceCount: 2,
  enrollmentCount: 1,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const CERT_HASH = 'a'.repeat(64);

const state: { enrollment: EduEnrollment | null } = { enrollment: null };

function detail(): EduCourseDetail {
  return {
    ...COURSE_SUMMARY,
    resources: [RESOURCE_ONE, RESOURCE_TWO],
    enrollment: state.enrollment,
  };
}

beforeEach(() => {
  store.reset();
  store.state.user.authed = true;
  store.state.user.id = 'u1';
  store.state.user.name = 'Learner';
  store.state.user.role = 'user';
  store.commit();

  state.enrollment = null;
  vi.mocked(eduApi.listCourses).mockResolvedValue({ ok: true, data: { courses: [COURSE_SUMMARY], pagination: { page: 1, limit: 50, total: 1, pages: 1 } } });
  vi.mocked(eduApi.list).mockResolvedValue({ ok: true, data: { resources: [RESOURCE_ONE, RESOURCE_TWO], pagination: { page: 1, limit: 50, total: 2, pages: 1 }, categories: ['general'] } });
  vi.mocked(eduApi.getCourse).mockImplementation(async () => ({ ok: true, data: { course: detail() } }));
  vi.mocked(eduApi.createCourse).mockResolvedValue({ ok: true, data: { course: COURSE_SUMMARY } });
  vi.mocked(eduApi.enrollCourse).mockImplementation(async () => {
    state.enrollment = {
      id: 'enr1',
      courseId: 'c1',
      status: 'enrolled',
      completedResourceIds: [],
      enrolledAt: '2026-01-02T00:00:00.000Z',
      completedAt: null,
      certificate: null,
    };
    return { ok: true, data: { enrollment: state.enrollment } };
  });
  vi.mocked(eduApi.completeCourseResource).mockImplementation(async (_courseId, resourceId) => {
    if (!state.enrollment) throw new Error('not enrolled');
    const completed = Array.from(new Set([...state.enrollment.completedResourceIds, resourceId]));
    const isComplete = completed.length === 2;
    state.enrollment = {
      ...state.enrollment,
      status: isComplete ? 'completed' : 'enrolled',
      completedResourceIds: completed,
      completedAt: isComplete ? '2026-01-03T00:00:00.000Z' : null,
      certificate: isComplete
        ? { code: 'MLC-EDU-ABCDEF123456', hash: CERT_HASH, issuedAt: '2026-01-03T00:00:00.000Z', chain: { status: 'registered', recordId: 'rec-cert' } }
        : null,
    };
    return { ok: true, data: { enrollment: state.enrollment, certificateIssued: isComplete } };
  });
  vi.mocked(eduApi.verifyCertificate).mockResolvedValue({
    ok: true,
    data: {
      certificate: {
        code: 'MLC-EDU-ABCDEF123456',
        hash: CERT_HASH,
        recipientName: 'Learner',
        courseId: 'c1',
        courseTitle: 'Blockchain 101',
        issuedAt: '2026-01-03T00:00:00.000Z',
        completedAt: '2026-01-03T00:00:00.000Z',
        valid: true,
        onChainVerified: true,
        chain: { status: 'registered', recordId: 'rec-cert' },
      },
    },
  });
});

afterEach(() => {
  cleanup();
});

describe('EduCourses', () => {
  test('lists published courses', async () => {
    render(<EduCourses />);
    expect(await screen.findByText('Blockchain 101')).toBeInTheDocument();
    expect(screen.getByText(/2 resources/)).toBeInTheDocument();
  });

  test('enrolls, tracks progress, issues and verifies a certificate', async () => {
    render(<EduCourses />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open →' }));
    expect(await screen.findByText(/Resource One/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Enroll' }));
    await waitFor(() => expect(eduApi.enrollCourse).toHaveBeenCalledWith('c1'));
    expect(await screen.findByText(/Progress: 0 \/ 2/)).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('button', { name: 'Mark complete' })[0]);
    await waitFor(() => expect(eduApi.completeCourseResource).toHaveBeenCalledWith('c1', 'r1'));
    expect(await screen.findByText(/Progress: 1 \/ 2/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Mark complete' }));
    await waitFor(() => expect(eduApi.completeCourseResource).toHaveBeenCalledWith('c1', 'r2'));
    expect(await screen.findByText('MLC-EDU-ABCDEF123456')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Verify certificate' }));
    await waitFor(() => expect(eduApi.verifyCertificate).toHaveBeenCalledWith('MLC-EDU-ABCDEF123456'));
    expect(await screen.findByText(/Certificate valid and matches the on-chain record/)).toBeInTheDocument();
  });

  test('creates a course with resources in the selected order', async () => {
    render(<EduCourses />);
    fireEvent.click(await screen.findByRole('button', { name: '+ Create course' }));
    fireEvent.change(screen.getByLabelText('Course title'), { target: { value: 'New Path' } });
    await screen.findByText('Resource One');

    fireEvent.click(screen.getByLabelText('Resource Two'));
    fireEvent.click(screen.getByLabelText('Resource One'));
    fireEvent.click(screen.getByRole('button', { name: 'Create course' }));

    await waitFor(() =>
      expect(eduApi.createCourse).toHaveBeenCalledWith({
        title: 'New Path',
        description: '',
        category: 'general',
        resourceIds: ['r2', 'r1'],
      })
    );
  });
});
