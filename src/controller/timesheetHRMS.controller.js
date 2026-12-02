const axios = require('axios');
const XLSX = require('xlsx');

// Main function to get timesheet data for specific project category and export to Excel
const getFilteredTimesheetData = async (req, res) => {
  try {
    const { 
      projectCategoryName = "Flow management application development (NBD2790)",
      projectCode = "I:A&A:SP:PROJCT"
    } = req.body;
    
    console.log("========================================");
    console.log("Starting Excel Export");
    console.log("Project Category:", projectCategoryName);
    console.log("Project Code:", projectCode);
    console.log("========================================");
    
    // Step 1: Get token
    const tokenResponse = await axios.post(
      "https://hr.hwtpl.com/AhanaApi/Ahana/GetToken",
      {
        EncKey1: process.env.EncKey1,
        EncKey2: process.env.EncKey2,
      },
      {
        headers: {
          "Content-Type": "application/json",
          Cookie: "ASP.NET_SessionId=im0vi4l3zk0tnkkbzzmalinv",
        },
      }
    );
    
    const token = tokenResponse?.data?.data?.[0]?.Table?.[0]?.Token;
    if (!token) {
      console.error("Failed to get token");
      return res.status(500).json({
        success: false,
        error: "Failed to get authentication token"
      });
    }
    
    const uniqueId = "29293";
    console.log("✓ Token obtained successfully");

    // Step 2: Get timesheet data
    const timesheetResponse = await axios.post(
      "https://hr.hwtpl.com/AhanaApi/Ahana/GetTimeSheetData",
      {
        PROJECTCODE: projectCode,
        Token: token,
        UniqueId: uniqueId,
      },
      {
        headers: {
          "Content-Type": "application/json",
          Cookie: "ASP.NET_SessionId=im0vi4l3zk0tnkkbzzmalinv",
        },
      }
    );

    console.log("✓ Timesheet data received");

    // Step 3: Filter for specific project category name
    const filteredData = filterTimesheetData(timesheetResponse?.data?.data || [], projectCategoryName);
    
    console.log(`✓ Found ${filteredData.length} records for project category`);

    if (filteredData.length === 0) {
      return res.status(404).json({
        success: false,
        message: `No records found for project category: ${projectCategoryName}`,
        data: []
      });
    }

    // Step 4: Get employee details for each entry
    const enrichedData = await enrichWithEmployeeDetails(filteredData);
    
    console.log(`✓ Enriched ${enrichedData.length} records with employee details`);

    // Step 5: Export to Excel
    const excelBuffer = await exportToExcel(enrichedData, projectCategoryName);
    
    console.log(`✓ Excel file generated successfully, size: ${(excelBuffer.length / 1024).toFixed(2)} KB`);
    console.log("========================================");
    
    // Return Excel file as download
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename=timesheet_${projectCategoryName.replace(/[^a-zA-Z0-9]/g, '_')}_${new Date().toISOString().split('T')[0]}.xlsx`);
    res.setHeader('Content-Length', excelBuffer.length);
    
    return res.send(excelBuffer);
    
  } catch (error) {
    console.error("❌ Error in getFilteredTimesheetData:", error);
    return res.status(500).json({ 
      success: false, 
      error: error.message,
      details: error.response?.data || "Unknown error"
    });
  }
};

// Helper function to filter timesheet data with proper nested array handling
const filterTimesheetData = (data, targetCategory) => {
  const filtered = [];
  
  if (!Array.isArray(data)) {
    console.log("Data is not an array, type:", typeof data);
    return filtered;
  }
  
  console.log(`Processing ${data.length} employee groups`);
  
  data.forEach((employeeGroup) => {
    if (!Array.isArray(employeeGroup)) {
      return;
    }
    
    employeeGroup.forEach((employeeObj) => {
      if (!employeeObj || typeof employeeObj !== 'object') {
        return;
      }
      
      // Extract employee information
      let employeeId = 'N/A';
      let employeeName = 'N/A';
      
      if (employeeObj.EmployeeInformation) {
        employeeId = employeeObj.EmployeeInformation.employee_id || 'N/A';
        employeeName = employeeObj.EmployeeInformation.employee_name || 'N/A';
      }
      
      if (employeeObj.ProjectDetails && Array.isArray(employeeObj.ProjectDetails)) {
        employeeObj.ProjectDetails.forEach((project) => {
          if (project.projectcategory_name && 
              project.projectcategory_name === targetCategory) {
            
            filtered.push({
              employee_id: employeeId,
              employee_name: employeeName,
              projectcategory_code: project.projectcategory_code || 'N/A',
              projectcategory_name: project.projectcategory_name || 'N/A',
              number_of_hours: project.number_of_hours || 0,
              from_date: project["From Date"] || project.FromDate || 'N/A',
              to_date: project["To Date"] || project.ToDate || 'N/A',
              project_code: project.project_code || 'N/A',
              project_name: project.project_name || 'N/A',
              task_description: project.task_description || '',
              duration: project.duration || '',
              approval_status: project.approval_status || 'N/A',
              approved_by: project.approved_by || 'N/A',
              submitted_on: project.submitted_on || 'N/A',
              approved_on: project.approved_on || 'N/A',
              remarks: project.remarks || ''
            });
          }
        });
      }
    });
  });
  
  return filtered;
};

// Helper function to get employee details from HRMS
const getEmployeeDetailsFromHRMS = async (emp_id) => {
  try {
    if (!emp_id || emp_id === 'N/A') {
      return null;
    }

    const tokenResponse = await axios.post(
      "https://hr.hwtpl.com/AhanaApi/Ahana/GetToken",
      {
        EncKey1: process.env.EncKey1,
        EncKey2: process.env.EncKey2,
      },
      { 
        headers: { 
          "Content-Type": "application/json",
          Cookie: "ASP.NET_SessionId=im0vi4l3zk0tnkkbzzmalinv",
        },
        timeout: 10000
      }
    );

    const token = tokenResponse?.data?.data?.[0]?.Table?.[0]?.Token;
    if (!token) {
      return null;
    }

    const employeeResponse = await axios.post(
      "https://hr.hwtpl.com/AhanaApi/Ahana/GetAllEmployeeData",
      {
        Token: token,
        UniqueId: "29293",
      },
      { 
        headers: { 
          "Content-Type": "application/json",
          Cookie: "ASP.NET_SessionId=im0vi4l3zk0tnkkbzzmalinv",
        },
        timeout: 10000
      }
    );

    const employees = employeeResponse?.data?.data?.[0]?.rows || [];
    
    if (!employees.length) {
      return null;
    }

    const employee = employees.find(
      (emp) =>
        emp?.Employee_ID == emp_id &&
        emp?.Employee_Status === "Active"
    );

    if (!employee) {
      return null;
    }

    return {
      department: employee.Name_of_Department || 'N/A',
      designation: employee.Employee_Designation || 'N/A'
    };
  } catch (err) {
    // Silent fail - we'll use N/A values
    return null;
  }
};

// Helper function to enrich with employee details
const enrichWithEmployeeDetails = async (filteredData) => {
  const enrichedData = [];
  const employeeCache = new Map();
  
  console.log(`Enriching ${filteredData.length} records with employee details...`);
  
  // Process in batches to avoid rate limiting
  const batchSize = 10;
  
  for (let i = 0; i < filteredData.length; i += batchSize) {
    const batch = filteredData.slice(i, i + batchSize);
    const batchPromises = batch.map(async (entry) => {
      try {
        let employeeDetails = null;
        const empId = entry.employee_id;
        
        if (empId && empId !== 'N/A' && employeeCache.has(empId)) {
          employeeDetails = employeeCache.get(empId);
        } else if (empId && empId !== 'N/A') {
          employeeDetails = await getEmployeeDetailsFromHRMS(empId);
          employeeCache.set(empId, employeeDetails);
        }
        
        return {
          ...entry,
          department: employeeDetails?.department || 'N/A',
          designation: employeeDetails?.designation || 'N/A'
        };
      } catch (error) {
        return {
          ...entry,
          department: 'N/A',
          designation: 'N/A'
        };
      }
    });
    
    const batchResults = await Promise.all(batchPromises);
    enrichedData.push(...batchResults);
    
    if ((i + batchSize) < filteredData.length) {
      console.log(`Processed ${Math.min(i + batchSize, filteredData.length)} of ${filteredData.length} records`);
    }
  }
  
  console.log(`✓ Enriched ${enrichedData.length} records successfully`);
  return enrichedData;
};

// Helper function to export to Excel
const exportToExcel = (data, projectName) => {
  try {
    console.log(`Preparing Excel export for ${data.length} records...`);
    
    const excelData = data.map(item => ({
      'Employee ID': item.employee_id || 'N/A',
      'Employee Name': item.employee_name || 'N/A',
      'Department': item.department || 'N/A',
      'Designation': item.designation || 'N/A',
      'Project Code': item.project_code || 'N/A',
      'Project Name': item.project_name || 'N/A',
      'Project Category Code': item.projectcategory_code || 'N/A',
      'Project Category': item.projectcategory_name || 'N/A',
      'Task Description': item.task_description || '',
      'Duration': item.duration || '',
      'Hours Spent': parseFloat(item.number_of_hours) || 0,
      'From Date': item.from_date || 'N/A',
      'To Date': item.to_date || 'N/A',
      'Approval Status': item.approval_status || 'N/A',
      'Approved By': item.approved_by || 'N/A',
      'Submitted On': item.submitted_on || 'N/A',
      'Approved On': item.approved_on || 'N/A',
      'Remarks': item.remarks || ''
    }));

    const workbook = XLSX.utils.book_new();
    const worksheet = XLSX.utils.json_to_sheet(excelData);

    // Set column widths
    worksheet['!cols'] = [
      { wch: 15 }, { wch: 25 }, { wch: 20 }, { wch: 30 },
      { wch: 20 }, { wch: 40 }, { wch: 20 }, { wch: 45 },
      { wch: 30 }, { wch: 12 }, { wch: 12 }, { wch: 15 },
      { wch: 15 }, { wch: 15 }, { wch: 12 }, { wch: 15 },
      { wch: 15 }, { wch: 20 }
    ];

    XLSX.utils.book_append_sheet(workbook, worksheet, 'Timesheet Data');
    const excelBuffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
    
    return excelBuffer;
  } catch (error) {
    console.error("Error exporting to Excel:", error);
    throw error;
  }
};

module.exports = {
  getFilteredTimesheetData,
};