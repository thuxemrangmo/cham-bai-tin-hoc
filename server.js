const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASS || 'giaovien123'; // Mật khẩu trang giáo viên
const DATA_FILE = path.join(__dirname, 'data.json');

app.use(express.json({ limit: '2mb' }));
app.use(express.static('public'));
app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});
// Khởi tạo dữ liệu mẫu ban đầu nếu chưa có file data.json
let db = {
  problem: {
    title: "Bài 1: Tính tổng hai số nguyên",
    description: "Viết chương trình nhập vào hai số nguyên a và b từ bàn phím (cách nhau bởi dấu cách hoặc xuống dòng). In ra tổng của hai số đó.\n\nVí dụ:\nInput:\n3 5\nOutput:\n8",
    maxScore: 10,
    testCases: [
      { input: "3 5", output: "8" },
      { input: "10 20", output: "30" },
      { input: "-5 5", output: "0" },
      { input: "100 250", output: "350" }
    ]
  },
  submissions: []
};

if (fs.existsSync(DATA_FILE)) {
  try {
    db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch (e) {
    console.error("Lỗi đọc file data.json, dùng dữ liệu mặc định.");
  }
}

function saveDB() {
  fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2), 'utf8');
}

// Hàm chuẩn hóa chuỗi output (xóa khoảng trắng thừa cuối dòng và chuẩn hóa \r\n)
function normalizeOutput(str) {
  if (!str) return "";
  return str
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => line.trimEnd())
    .join('\n')
    .trim();
}

// Hàm gọi Piston API (hỗ trợ biến môi trường PISTON_URL, thử lại & fallback endpoint)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let cachedCompilers = null;

async function resolveWandboxCompiler(language, excludeNames = []) {
  if (!cachedCompilers) {
    const res = await fetch('https://wandbox.org/api/list.json', {
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) throw new Error(`Wandbox list HTTP ${res.status}`);
    cachedCompilers = await res.json();
  }

  const list = Array.isArray(cachedCompilers) ? cachedCompilers : [];
  const excluded = new Set(excludeNames);
  const isCpp = language === 'cpp';

  const candidates = list.filter((item) => {
    const name = String(item.name || '');
    if (!name || excluded.has(name)) return false;
    const lang = String(item.language || '').toLowerCase();
    const lower = name.toLowerCase();

    if (isCpp) {
      return (lang === 'c++' || lang === 'cpp') && lower.includes('gcc');
    }
    return lang.includes('python') && lower.includes('cpython');
  });

  candidates.sort((a, b) => {
    const score = (n) => {
      const s = String(n).toLowerCase();
      let p = 0;
      if (s.includes('head') || s.includes('pp') || s.includes('git')) p += 10;
      if (s.includes('cpython')) p -= 5;
      return p;
    };
    return score(a.name) - score(b.name);
  });

  return candidates[0]?.name || (isCpp ? 'gcc-head' : 'cpython-3.13.0');
}

async function runCodeOnPiston(language, code, stdin) {
  const compiler = await resolveWandboxCompiler(language);
  const payload = JSON.stringify({
    compiler,
    code,
    stdin,
    save: false
  });

  let lastError = new Error('Máy chủ biên dịch đang bận, vui lòng thử lại sau vài giây.');

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await fetch('https://wandbox.org/api/compile.json', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        signal: AbortSignal.timeout(15000)
      });

      const rawText = await response.text();
      if (!response.ok) {
        lastError = new Error(`Wandbox ${response.status} (${compiler}): ${rawText.slice(0, 200)}`);
        console.error(lastError.message);
        if (response.status !== 429 && response.status < 500) break;
      } else {
        const data = JSON.parse(rawText);
        const compileFailed = Boolean(
          data.compiler_error && !data.program_output && !data.program_message
        );
    const stderrAll = String(data.program_error || '');
        if (stderrAll.includes('catatonit:2') || stderrAll.includes('No such file or directory')) {
          cachedCompilers = null;
        }
        return {
          compile: compileFailed
            ? { code: 1, stderr: data.compiler_error, output: data.compiler_message || '' }
            : { code: 0 },
          run: {
            code: Number(data.status ?? 0),
            stdout: data.program_output || '',
            stderr: data.program_error || ''
          }
        };
      }
    } catch (err) {
      lastError = new Error(`Wandbox lỗi mạng (${compiler}): ${err.message}`);
      console.error(lastError.message);
    }

    if (attempt < 2) await sleep(800);
  }

  throw lastError;
}
// API lấy đề bài cho học sinh (ẩn bộ test)
app.get('/api/problem', (req, res) => {
  res.json({
    title: db.problem.title,
    description: db.problem.description,
    maxScore: db.problem.maxScore,
    totalTests: db.problem.testCases.length
  });
});

// API học sinh nộp bài & chấm tự động
app.post('/api/submit', async (req, res) => {
  const { studentName, language, code } = req.body;
  if (!studentName || !studentName.trim()) {
    return res.status(400).json({ error: 'Vui lòng nhập Họ và tên!' });
  }
  if (!code || !code.trim()) {
    return res.status(400).json({ error: 'Vui lòng nhập mã nguồn trước khi nộp!' });
  }

  const tests = db.problem.testCases;
  if (tests.length === 0) {
    return res.status(400).json({ error: 'Giáo viên chưa cập nhật bộ test cho bài này.' });
  }

  let passed = 0;
  let details = [];

  try {
    for (let i = 0; i < tests.length; i++) {
      const tc = tests[i];
      const result = await runCodeOnPiston(language, code, tc.input);

      // Kiểm tra lỗi biên dịch (C++)
      if (result.compile && result.compile.code !== 0) {
        return res.json({
          success: true,
          score: 0,
          passed: 0,
          total: tests.length,
          status: 'Lỗi biên dịch (Compile Error)',
          message: result.compile.stderr || result.compile.output
        });
      }

      // Kiểm tra lỗi khi chạy (Runtime Error / TLE)
      if (result.run.code !== 0) {
        details.push(`Test ${i + 1}: Lỗi thực thi (${result.run.stderr ? result.run.stderr.split('\n')[0] : 'Runtime Error'})`);
        continue;
      }

      const actualOut = normalizeOutput(result.run.stdout);
      const expectedOut = normalizeOutput(tc.output);

      if (actualOut === expectedOut) {
        passed++;
        details.push(`Test ${i + 1}: Đúng (AC)`);
      } else {
        details.push(`Test ${i + 1}: Sai kết quả (WA)`);
      }
    }

    const score = Number(((passed / tests.length) * db.problem.maxScore).toFixed(2));
    const submissionRecord = {
      id: Date.now(),
      studentName: studentName.trim(),
      language: language === 'cpp' ? 'C++' : 'Python',
      passed,
      total: tests.length,
      score,
      submittedAt: new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' }),
      code
    };

    db.submissions.unshift(submissionRecord);
    saveDB();

    res.json({
      success: true,
      score,
      passed,
      total: tests.length,
      status: passed === tests.length ? 'Hoàn thành xuất sắc!' : 'Đã chấm xong',
      details
    });
  } catch (err) {
    console.error('SUBMIT_ERROR:', err);
    res.status(500).json({ error: 'Máy chủ biên dịch đang bận, vui lòng thử lại sau vài giây.' });
  }
});

// ================= API DÀNH CHO GIÁO VIÊN =================
function checkAuth(req, res, next) {
  const pass = req.headers['x-admin-password'];
  if (pass !== ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Sai mật khẩu giáo viên!' });
  }
  next();
}

app.get('/api/admin/data', checkAuth, (req, res) => {
  res.json(db);
});

app.post('/api/admin/problem', checkAuth, (req, res) => {
  const { title, description, maxScore, testCases } = req.body;
  db.problem = {
    title,
    description,
    maxScore: Number(maxScore) || 10,
    testCases: testCases || []
  };
  saveDB();
  res.json({ success: true });
});

app.delete('/api/admin/submissions', checkAuth, (req, res) => {
  db.submissions = [];
  saveDB();
  res.json({ success: true });
});

// Xuất file CSV (Mở trực tiếp bằng Excel không lỗi font tiếng Việt)
app.get('/api/admin/export', (req, res) => {
  if (req.query.pass !== ADMIN_PASSWORD) {
    return res.status(401).send('Sai mật khẩu!');
  }
  let csv = '\uFEFFSTT,Họ và tên,Ngôn ngữ,Số test đúng,Tổng test,Điểm số,Thời gian nộp\n';
  db.submissions.forEach((s, index) => {
    const safeName = `"${s.studentName.replace(/"/g, '""')}"`;
    csv += `${index + 1},${safeName},${s.language},${s.passed},${s.total},${s.score},"${s.submittedAt}"\n`;
  });

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="Bang_Diem_Lap_Trinh.csv"');
  res.send(csv);
});

app.listen(PORT, () => {
  console.log(`Hệ thống đang chạy tại cổng ${PORT}`);
});
