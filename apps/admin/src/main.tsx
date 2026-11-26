import { ConfigProvider, Layout, Typography } from 'antd';
import viVN from 'antd/locale/vi_VN';
import { createRoot } from 'react-dom/client';
import './style.css';

function App() {
  return (
    <ConfigProvider locale={viVN}>
      <Layout className="app-shell">
        <Layout.Header className="app-header">
          Mini Commerce · Quản trị
        </Layout.Header>
        <Layout.Content className="app-content">
          <main>
            <Typography.Title level={1}>
              Chào mừng đến trang quản trị
            </Typography.Title>
            <Typography.Paragraph>
              Không gian quản trị đang được chuẩn bị. Các tính năng quản lý sẽ
              có trong các giai đoạn tiếp theo.
            </Typography.Paragraph>
          </main>
        </Layout.Content>
      </Layout>
    </ConfigProvider>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing root element');
createRoot(root).render(<App />);
