import { expect, test } from 'vitest';
import { extractNoticeFacts, findNoticeChanges, hasNoticeTextChanges } from '../src/parse/notice-changes.ts';

test('reads explicitly labelled facts and preserves the observed deadline date', () => {
  const facts = extractNoticeFacts([
    '发布日期：2026年11月20日',
    '请在申请截止日 2026 年 11 月 24 日前提交材料。',
    '活动时间：2026年11月27日（周五）9:30—11:00 北京时间',
    '活动地点：教学楼 101 室',
    '申请对象：全日制本科生',
    '申请方式：在教务系统提交申请',
    '附件要求：申请表需由导师签字',
    '附件一：申请表.pdf',
  ].join('\n'));

  expect(facts).toEqual({
    deadline: '2026-11-24', event_time: '2026-11-27 09:30–11:00 UTC+08:00', location: '教学楼 101 室',
    eligibility: '全日制本科生', application_method: '在教务系统提交申请', attachment: '申请表需由导师签字',
  });
});

test('reports changed facts after lines are reordered, while preserving identical facts', () => {
  const before = '活动地点：教学楼 101 室\n申请对象：仅本科生\n活动时间：2026-11-27 09:30\n申请方式：教务系统';
  const after = '申请方式：教务系统\n活动时间：2026年11月27日 10:30\n申请对象：本科生和硕士生\n活动地点：教学楼 203 室';
  expect(findNoticeChanges(extractNoticeFacts(before), extractNoticeFacts(after))).toEqual([
    { kind: 'event_time', before: '2026-11-27 09:30', after: '2026-11-27 10:30' },
    { kind: 'location', before: '教学楼 101 室', after: '教学楼 203 室' },
    { kind: 'eligibility', before: '仅本科生', after: '本科生和硕士生' },
  ]);
  expect(findNoticeChanges(extractNoticeFacts(before), extractNoticeFacts(before.split('\n').reverse().join('\n'))))
    .toEqual([]);
});

test('does not treat an absent, ambiguous or less precise field as a confirmed change', () => {
  const before = extractNoticeFacts([
    '申请截止日期：2026-11-24', '活动地点：教学楼 101 室',
    '活动时间：2026-11-27 09:30', '报名方式：教务系统', '附件要求：导师签字',
  ].join('\n'));
  const after = extractNoticeFacts([
    '申请截止日期：2026-11-27', '申请截止日期：2026-11-28',
    '活动地点：待定', '活动时间：2026-11-27', '申请链接：https://campus.example/new', '附件一：申请表二版.pdf',
  ].join('\n'));
  expect(after).toEqual({ event_time: '2026-11-27' });
  expect(findNoticeChanges(before, after)).toEqual([]);
});

test('distinguishes a method or substantive attachment change from a bare URL or filename', () => {
  const before = extractNoticeFacts('办理方式：线下提交纸质材料\n附件要求：申请表需由导师签字');
  const after = extractNoticeFacts('办理方式：教务系统提交电子材料\n附件要求：申请表需由导师和院系盖章');
  expect(findNoticeChanges(before, after)).toEqual([
    { kind: 'application_method', before: '线下提交纸质材料', after: '教务系统提交电子材料' },
    { kind: 'attachment', before: '申请表需由导师签字', after: '申请表需由导师和院系盖章' },
  ]);
  expect(extractNoticeFacts('附件内容：申请表.pdf\n附件版本：https://campus.example/apply.pdf')).toEqual({});
});

test('treats an added timezone annotation or end time as new precision', () => {
  const before = extractNoticeFacts('讲座时间：2026-11-27 09:30');
  const after = extractNoticeFacts('讲座时间：2026-11-27 09:30-11:00 北京时间');
  expect(findNoticeChanges(before, after)).toEqual([]);
  const revised = extractNoticeFacts('讲座时间：2026-11-27 09:30-11:30 北京时间');
  expect(findNoticeChanges(after, revised)).toMatchObject([{ kind: 'event_time' }]);
});

test('counts repeated text under its applicant heading and ignores pure reordering and click counts', () => {
  const before = '本科生：\n系统提交\n提交后核对\n研究生：\n邮箱提交\n点击数：12';
  const reordered = '研究生：\n邮箱提交\n本科生：\n提交后核对\n系统提交\n点击数：30';
  const movedToAnotherApplicant = '本科生：\n邮箱提交\n提交后核对\n研究生：\n系统提交\n点击数：30';
  const appearedTwice = '本科生：\n系统提交\n提交后核对\n系统提交\n研究生：\n邮箱提交';

  expect(hasNoticeTextChanges(before, reordered)).toBe(false);
  expect(hasNoticeTextChanges(before, movedToAnotherApplicant)).toBe(true);
  expect(hasNoticeTextChanges(before, appearedTwice)).toBe(true);
});
