import { expect, test } from 'vitest';
import {
  extractNoticeFacts,
  findNoticeChanges,
  hasNoticeTextChanges,
  type NoticeFactKind,
} from '../src/parse/notice-changes.ts';

interface BenchmarkCase {
  readonly id: string;
  readonly label: 'positive' | 'negative';
  readonly expectedKind?: NoticeFactKind;
  readonly before: string;
  readonly after: string;
}

const dataset: readonly BenchmarkCase[] = [
  // === 24 Positive Fact-Change Cases (covering all 6 key fact kinds) ===
  {
    id: 'pos-deadline-1',
    label: 'positive',
    expectedKind: 'deadline',
    before: '申请截止日期：2026-11-24\n请按时提交材料。',
    after: '申请截止日期：2026-11-28\n请按时提交材料。',
  },
  {
    id: 'pos-deadline-2',
    label: 'positive',
    expectedKind: 'deadline',
    before: '报名截止时间为 2026年11月20日。',
    after: '报名截止时间延至 2026年11月25日。',
  },
  {
    id: 'pos-deadline-3',
    label: 'positive',
    expectedKind: 'deadline',
    before: '提交截止日：2026.12.01',
    after: '提交截止日调整至 2026.12.05',
  },
  {
    id: 'pos-deadline-4',
    label: 'positive',
    expectedKind: 'deadline',
    before: '申报截止：2026/11/18',
    after: '申报截止改为 2026/11/22',
  },
  {
    id: 'pos-event-time-1',
    label: 'positive',
    expectedKind: 'event_time',
    before: '讲座时间：2026-11-25 14:00-16:00',
    after: '讲座时间：2026-11-26 14:00-16:00',
  },
  {
    id: 'pos-event-time-2',
    label: 'positive',
    expectedKind: 'event_time',
    before: '活动时间：2026年11月25日 09:30',
    after: '活动时间：2026年11月25日 10:30',
  },
  {
    id: 'pos-event-time-3',
    label: 'positive',
    expectedKind: 'event_time',
    before: '会议时间：2026-12-02 14:00-15:00 北京时间',
    after: '会议时间：2026-12-02 14:00-16:30 北京时间',
  },
  {
    id: 'pos-event-time-4',
    label: 'positive',
    expectedKind: 'event_time',
    before: '报告时间：2026-11-28',
    after: '报告时间：2026-11-29',
  },
  {
    id: 'pos-location-1',
    label: 'positive',
    expectedKind: 'location',
    before: '讲座地点：理科楼 301',
    after: '讲座地点：信息大楼 B204',
  },
  {
    id: 'pos-location-2',
    label: 'positive',
    expectedKind: 'location',
    before: '活动地点：主楼报告厅',
    after: '活动地点：学生活动中心多功能厅',
  },
  {
    id: 'pos-location-3',
    label: 'positive',
    expectedKind: 'location',
    before: '线下地点：软件楼 102',
    after: '线下地点：计算机楼 508',
  },
  {
    id: 'pos-location-4',
    label: 'positive',
    expectedKind: 'location',
    before: '会议地点：行政楼二层会议室',
    after: '会议地点：线上腾讯会议 123-456-789',
  },
  {
    id: 'pos-eligibility-1',
    label: 'positive',
    expectedKind: 'eligibility',
    before: '适用对象：2023级全日制本科生',
    after: '适用对象：2023级、2024级全日制本科生',
  },
  {
    id: 'pos-eligibility-2',
    label: 'positive',
    expectedKind: 'eligibility',
    before: '申请条件：专业排名前10%',
    after: '申请条件：专业排名前20%',
  },
  {
    id: 'pos-eligibility-3',
    label: 'positive',
    expectedKind: 'eligibility',
    before: '报名条件：在读硕士研究生',
    after: '报名条件：在读硕士及博士研究生',
  },
  {
    id: 'pos-eligibility-4',
    label: 'positive',
    expectedKind: 'eligibility',
    before: '资格要求：英语六级 500 分及以上',
    after: '资格要求：英语六级 450 分及以上',
  },
  {
    id: 'pos-method-1',
    label: 'positive',
    expectedKind: 'application_method',
    before: '申请方式：登录教务系统在线填报',
    after: '申请方式：将纸质版交至学院教务办 205',
  },
  {
    id: 'pos-method-2',
    label: 'positive',
    expectedKind: 'application_method',
    before: '报名方式：发送简历至 apply@univ.example',
    after: '报名方式：通过问卷星表单在线提交',
  },
  {
    id: 'pos-method-3',
    label: 'positive',
    expectedKind: 'application_method',
    before: '办理方式：线上审批',
    after: '办理方式：线上预约后携带学生证现场办理',
  },
  {
    id: 'pos-method-4',
    label: 'positive',
    expectedKind: 'application_method',
    before: '提交方式：由班长统一汇总提交',
    after: '提交方式：学生个人直接上传至评奖系统',
  },
  {
    id: 'pos-attachment-1',
    label: 'positive',
    expectedKind: 'attachment',
    before: '附件要求：需提交成绩单与申请表',
    after: '附件要求：需提交成绩单、申请表及导师推荐信',
  },
  {
    id: 'pos-attachment-2',
    label: 'positive',
    expectedKind: 'attachment',
    before: '附件版本：2026版申请表（v1）',
    after: '附件版本：2026版申请表（v2修订版）',
  },
  {
    id: 'pos-attachment-3',
    label: 'positive',
    expectedKind: 'attachment',
    before: '附件材料要求：PDF格式，不超过5MB',
    after: '附件材料要求：合并为单个PDF并加盖学院公章',
  },
  {
    id: 'pos-attachment-4',
    label: 'positive',
    expectedKind: 'attachment',
    before: '附件提交要求：需附带获奖证书复印件',
    after: '附件提交要求：无需附带复印件，仅需电子扫描件',
  },

  // === 16 Negative Non-Fact-Change Cases (MUST produce 0 false positives!) ===
  {
    id: 'neg-click-count-1',
    label: 'negative',
    before: '点击数：128\n申请截止日期：2026-11-24\n讲座地点：主楼 101',
    after: '点击数：2048\n申请截止日期：2026-11-24\n讲座地点：主楼 101',
  },
  {
    id: 'neg-view-count-2',
    label: 'negative',
    before: '浏览量：45次\n适用对象：全体本科生',
    after: '浏览量：999次\n适用对象：全体本科生',
  },
  {
    id: 'neg-visit-count-3',
    label: 'negative',
    before: '访问量 10\n办理方式：网上申报',
    after: '访问量 502\n办理方式：网上申报',
  },
  {
    id: 'neg-pinned-cosmetic-4',
    label: 'negative',
    before: '[置顶] 2026年度奖学金通知\n申请截止日期：2026-11-24',
    after: '2026年度奖学金通知\n申请截止日期：2026-11-24',
  },
  {
    id: 'neg-pure-reorder-5',
    label: 'negative',
    before: '一、注意事项\n1. 携带校园卡\n2. 提前10分钟到场\n申请截止日期：2026-11-24',
    after: '一、注意事项\n1. 提前10分钟到场\n2. 携带校园卡\n申请截止日期：2026-11-24',
  },
  {
    id: 'neg-whitespace-6',
    label: 'negative',
    before: '讲座地点：理科楼 301\n\n申请截止日期：2026-11-24',
    after: '讲座地点：   理科楼   301  \n申请截止日期：2026-11-24',
  },
  {
    id: 'neg-fullwidth-colon-7',
    label: 'negative',
    before: '适用对象：全体本科生。',
    after: '适用对象: 全体本科生',
  },
  {
    id: 'neg-date-format-8',
    label: 'negative',
    before: '申请截止日期：2026-11-05',
    after: '申请截止日期：2026年11月5日',
  },
  {
    id: 'neg-timezone-equiv-9',
    label: 'negative',
    before: '会议时间：2026-11-25 14:00-16:00 北京时间',
    after: '会议时间：2026-11-25 06:00-08:00 Z',
  },
  {
    id: 'neg-timezone-offset-10',
    label: 'negative',
    before: '活动时间：2026-11-25 09:00 UTC+08:00',
    after: '活动时间：2026-11-25 01:00 UTC+00:00',
  },
  {
    id: 'neg-placeholder-tbd-11',
    label: 'negative',
    before: '讲座地点：待定',
    after: '讲座地点：理科楼 201',
  },
  {
    id: 'neg-placeholder-see-attachment-12',
    label: 'negative',
    before: '适用对象：详见附件1',
    after: '适用对象：全体研究生',
  },
  {
    id: 'neg-attachment-filename-13',
    label: 'negative',
    before: '附件要求：apply_v1.pdf',
    after: '附件要求：apply_v2.pdf',
  },
  {
    id: 'neg-applicant-scoped-14',
    label: 'negative',
    before: '本科生：\n申请方式：教务系统\n研究生：\n申请方式：研究生系统',
    after: '本科生：\n申请方式：新教务系统\n研究生：\n申请方式：研究生系统',
  },
  {
    id: 'neg-date-precision-refinement-15',
    label: 'negative',
    before: '讲座时间：2026-11-25',
    after: '讲座时间：2026-11-25 14:00',
  },
  {
    id: 'neg-editorial-typo-16',
    label: 'negative',
    before: '欢迎各位同学积极参与本学期学术沙龙活动。\n讲座地点：学术厅 A101',
    after: '热忱欢迎各位同学积极参加本学期学术沙龙活动。\n讲座地点：学术厅 A101',
  },
];

test('achieves >= 90% recall and 0% false positive rate on labeled content-change benchmark dataset', () => {
  let tp = 0;
  let fn = 0;
  let fp = 0;
  let tn = 0;
  const misses: string[] = [];
  const falsePositives: string[] = [];

  for (const item of dataset) {
    const beforeFacts = extractNoticeFacts(item.before);
    const afterFacts = extractNoticeFacts(item.after);
    const changes = findNoticeChanges(beforeFacts, afterFacts);
    const detected = changes.length > 0;

    if (item.label === 'positive') {
      if (detected && (!item.expectedKind || changes.some((c) => c.kind === item.expectedKind))) {
        tp += 1;
      } else {
        fn += 1;
        misses.push(item.id);
      }
    } else {
      if (detected) {
        fp += 1;
        falsePositives.push(item.id);
      } else {
        tn += 1;
      }
    }
  }

  const recall = tp / (tp + fn);
  const falsePositiveRate = fp / (fp + tn);

  console.log(
    `[M2 change benchmark] TP=${tp}, FN=${fn}, FP=${fp}, TN=${tn} | Recall=${(recall * 100).toFixed(1)}%, FPR=${(falsePositiveRate * 100).toFixed(1)}%`,
  );

  expect(misses).toEqual([]);
  expect(falsePositives).toEqual([]);
  expect(recall).toBeGreaterThanOrEqual(0.9);
  expect(falsePositiveRate).toBe(0);

  // Also verify pure-reorder + click-count cases do not flag textChangePendingReview.
  expect(hasNoticeTextChanges(
    '点击数：128\n一、注意事项\n1. 携带校园卡\n2. 提前10分钟到场',
    '点击数：2048\n一、注意事项\n1. 提前10分钟到场\n2. 携带校园卡',
  )).toBe(false);
});
