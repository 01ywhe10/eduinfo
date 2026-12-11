const downloadAdminAttendance = (() => {
  'use strict';

  const templatePath = 'downloads/2026-training-progress-attendance_261204.xlsx';
  const excelType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const timeZone = 'Asia/Seoul';
  const dayLength = 86400000;
  const timestampFormat = new Intl.DateTimeFormat('sv-SE', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  });

  function excelDate(value) {
    return Date.parse(value) / dayLength + 25569;
  }

  async function getReportData() {
    const sync = window.completionSync;
    if (!sync?.configured) {
      return {
        source: '관리자 화면',
        statuses: new Map(Object.entries(adminCourseStatus)),
        trainees: getStoredTraineeData()
      };
    }

    const [rows, trainees] = await Promise.all([
      sync.fetchPrivateRows(),
      window.traineeSync.pull({ strict: true })
    ]);
    return {
      source: 'Supabase',
      statuses: new Map(rows.map(row => [row.course_id, {
        status: row.status,
        progress: row.progress,
        targetCount: row.target_count,
        completedCount: row.completed_count,
        extraCount: row.extra_count,
        eduDate: row.edu_date,
        updatedAt: row.updated_at,
        checkedTrainees: row.checked_trainees,
        round1Trainees: row.round1_trainees,
        round2Trainees: row.round2_trainees
      }])),
      trainees: trainees ?? getStoredTraineeData()
    };
  }

  function getDepartmentRows(trainees) {
    const departments = new Map();
    for (const trainee of trainees) {
      if (!departments.has(trainee.dept)) departments.set(trainee.dept, Array(12).fill(0));
      const counts = departments.get(trainee.dept);
      [trainee.processLvl, trainee.maintLvl, trainee.qualityLvl].forEach((level, field) => {
        const offset = field * 4;
        if (level === '전체' || level?.includes('초급')) counts[offset]++;
        if (level === '전체' || level?.includes('중급')) counts[offset + 1]++;
        if (!level || level.includes('선택')) counts[offset + 2]++;
        if (level?.includes('제외')) counts[offset + 3]++;
      });
    }
    return [...departments].map(([department, counts]) => [department, ...counts]);
  }

  function getStatusRows(statuses) {
    const courses = new Map(curriculumData.map(course => [course.id, course]));
    return [...statuses].sort(([a], [b]) => a.localeCompare(b)).map(([id, status]) => {
      const course = courses.get(id);
      const baseline = defaultCourseStatusData[id];
      const matches = ['status', 'progress', 'targetCount', 'completedCount', 'extraCount', 'eduDate']
        .every(key => (status[key] ?? '') === (baseline?.[key] ?? ''));
      const updatedAt = status.updatedAt
        ? excelDate(timestampFormat.format(new Date(status.updatedAt)).replace(' ', 'T') + ':00Z')
        : null;
      return [
        id, course?.level, course?.category, course?.title, status.status,
        Number(status.progress) / 100, Number(status.targetCount) || 0,
        Number(status.completedCount) || 0, Number(status.extraCount) || 0,
        status.eduDate, updatedAt, baseline ? (matches ? '일치' : '불일치') : '-'
      ];
    });
  }

  function getAttendanceRows(statuses, trainees) {
    const courseTrainees = buildDynamicCourseTraineeMap(trainees);
    const totals = { 참석: 0, 미참석: 0, 미확인: 0 };
    const rows = [];
    let coursesWithOutsideAttendance = 0;

    for (const course of curriculumData) {
      const status = statuses.get(course.id) || {};
      const fields = [course.id, course.level, course.category, course.title, status.eduDate];
      const round1 = new Set((status.round1Trainees || []).map(String));
      const round2 = new Set((status.round2Trainees || []).map(String));
      const checked = new Set([...(status.checkedTrainees || []).map(String), ...round1, ...round2]);
      const getRound = id => [round1.has(id) && '1차', round2.has(id) && '2차'].filter(Boolean).join(', ') || '차수 미확인';

      for (const trainee of courseTrainees[course.id]) {
        const id = String(trainee.empId);
        const attended = checked.delete(id);
        const result = attended ? '참석' : (status.status === '완료' ? '미참석' : '미확인');
        totals[result]++;
        rows.push([...fields, '정규대상', result, attended ? getRound(id) : '-', trainee.name, trainee.dept, id]);
      }

      if (checked.size) coursesWithOutsideAttendance++;
      const outsideByRound = new Map();
      for (const id of checked) {
        const round = getRound(id);
        outsideByRound.set(round, (outsideByRound.get(round) || 0) + 1);
      }
      for (const [round, count] of outsideByRound) {
        totals.참석 += count;
        rows.push([...fields, '명부 외', '참석', round, `명부 외 참석자 ${count}명`, null, null, '개인 식별정보는 포함하지 않음']);
      }
    }
    return { rows, totals, coursesWithOutsideAttendance };
  }

  // Update the template's worksheet XML in place to retain formulas, formatting and validation.
  async function editXml(zip, path, update) {
    const xml = await zip.file(path).async('string');
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    if (doc.querySelector('parsererror')) throw new Error('엑셀 양식 파일을 읽을 수 없습니다.');
    update(doc);
    zip.file(path, new XMLSerializer().serializeToString(doc));
  }

  function setCell(cell, value, keepFormula = false) {
    const kind = typeof value === 'number' ? 'n' : 'str';
    cell.setAttribute('t', kind);
    for (const child of Array.from(cell.children)) {
      if (!keepFormula || child.localName !== 'f') child.remove();
    }
    if (value == null || (kind === 'n' && !Number.isFinite(value))) return;
    const node = cell.ownerDocument.createElementNS(cell.namespaceURI, `${cell.prefix}:v`);
    node.textContent = value;
    cell.append(node);
  }

  function cellAt(doc, address) {
    return doc.querySelector(`c[r="${address}"]`);
  }

  async function replaceTable(zip, sheet, table, firstRow, lastColumn, rows, updateHeader) {
    await editXml(zip, `xl/worksheets/sheet${sheet}.xml`, doc => {
      if (updateHeader) updateHeader(doc);
      const sheetData = doc.querySelector('sheetData');
      const dataRows = Array.from(sheetData.children).filter(row => Number(row.getAttribute('r')) >= firstRow);
      const prototype = dataRows[0];
      dataRows.forEach(row => row.remove());
      // Keep one styled blank row when the table has no records.
      (rows.length ? rows : [[]]).forEach((values, index) => {
        const row = prototype.cloneNode(true);
        const number = firstRow + index;
        row.setAttribute('r', number);
        Array.from(row.children).forEach((cell, column) => {
          cell.setAttribute('r', cell.getAttribute('r').replace(/\d+$/, number));
          setCell(cell, values[column]);
        });
        sheetData.append(row);
      });
    });
    await editXml(zip, `xl/tables/table${table}.xml`, doc => {
      const range = `A${firstRow - 1}:${lastColumn}${firstRow + Math.max(rows.length, 1) - 1}`;
      doc.documentElement.setAttribute('ref', range);
      doc.querySelector('autoFilter').setAttribute('ref', range);
    });
  }

  async function buildWorkbook(zip, date, timestamp, { source, statuses, trainees }) {
    const statusRows = getStatusRows(statuses);
    const attendance = getAttendanceRows(statuses, trainees);
    const countStatus = status => statusRows.filter(row => row[4] === status).length;
    const sumColumn = column => statusRows.reduce((total, row) => total + row[column], 0);
    const attendanceCount = Object.values(attendance.totals).reduce((total, count) => total + count, 0);
    let upcoming = 0;
    let needsInput = 0;

    await editXml(zip, 'xl/worksheets/sheet2.xml', doc => {
      const cutoff = excelDate(date + 'T00:00:00Z');
      for (const row of Array.from(doc.querySelector('sheetData').children).slice(2)) {
        const [scheduledDate, , , , , , status] = row.children;
        if (!scheduledDate?.querySelector('v') || !status) continue;
        const pending = Number(scheduledDate.querySelector('v').textContent) > cutoff;
        setCell(status, pending ? '예정' : '실적 입력 필요');
        if (pending) upcoming++;
        else needsInput++;
      }
    });

    await Promise.all([
      editXml(zip, 'xl/worksheets/sheet1.xml', doc => {
        setCell(cellAt(doc, 'A2'), `교육일정 기준일: ${date} | 수강·참석·수료 실적은 교육실적 시트에 입력하세요.`);
        setCell(cellAt(doc, 'E5'), needsInput, true);
        setCell(cellAt(doc, 'G5'), upcoming, true);
        setCell(cellAt(doc, 'A20'), `${source} 현재 이수현황`);
        setCell(cellAt(doc, 'A22'), timestamp);
        [statusRows.length, countStatus('완료'), countStatus('진행중'), countStatus('미진행'),
          sumColumn(6), sumColumn(7), statusRows.filter(row => row[11] === '불일치').length]
          .forEach((value, index) => {
            const cell = cellAt(doc, `${'BCDEFGH'[index]}22`);
            const formula = cell.querySelector('f');
            formula.textContent = formula.textContent.replace(/\$64/g, () => `$${4 + Math.max(statusRows.length, 1)}`);
            setCell(cell, value, true);
          });
        setCell(cellAt(doc, 'A24'), '개인별 출석은 별도 시트에서 확인할 수 있습니다. 교육실적 시트에는 일정별 실적을 직접 입력하세요.');
      }),
      replaceTable(zip, 4, 3, 3, 'M', getDepartmentRows(trainees)),
      replaceTable(zip, 7, 5, 5, 'L', statusRows, doc => {
        setCell(cellAt(doc, 'A1'), `${source} 교육 이수현황`);
        setCell(cellAt(doc, 'A2'), `조회 기준: ${timestamp} (한국시간)`);
      }),
      replaceTable(zip, 8, 6, 6, 'L', attendance.rows, doc => {
        setCell(cellAt(doc, 'A2'), `조회 기준: ${timestamp} (한국시간) | ${source} 출석명단과 교육대상자 명부 대조`);
        setCell(cellAt(doc, 'A3'), `전체 참석 확인 대상: ${attendanceCount.toLocaleString('ko-KR')}건`);
        ['참석', '미참석', '미확인'].forEach((label, index) => {
          setCell(cellAt(doc, `${'DGJ'[index]}3`), `${label}: ${attendance.totals[label].toLocaleString('ko-KR')}`);
        });
        setCell(cellAt(doc, 'A4'), `완료 과정의 미등재 정규 대상자는 미참석, 미완료 과정은 미확인으로 표시했습니다. 명부 외 출석기록은 ${attendance.coursesWithOutsideAttendance}개 과정에서 익명 집계했습니다.`);
      })
    ]);

    return zip.generateAsync({ type: 'blob', mimeType: excelType, compression: 'DEFLATE' });
  }

  return async function download(button) {
    if (button.disabled) return;
    const timestamp = timestampFormat.format(new Date());
    const date = timestamp.slice(0, 10);
    const originalHtml = button.innerHTML;
    button.disabled = true;
    button.textContent = '엑셀 생성 중…';

    try {
      if (!window.JSZip) throw new Error('엑셀 생성 도구를 불러올 수 없습니다.');
      const [response, report] = await Promise.all([fetch(templatePath), getReportData()]);
      if (!response.ok) throw new Error('엑셀 양식을 불러올 수 없습니다.');
      const zip = await window.JSZip.loadAsync(await response.arrayBuffer());
      const blob = await buildWorkbook(zip, date, timestamp, report);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `2026-training-progress-attendance_${date.slice(2).replaceAll('-', '')}.xlsx`;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      console.error('참여율 집계 다운로드 실패:', error);
      alert('참여율 집계 엑셀을 생성하지 못했습니다. 연결 상태를 확인하고 다시 시도해 주세요.');
    } finally {
      button.innerHTML = originalHtml;
      button.disabled = false;
    }
  };
})();
